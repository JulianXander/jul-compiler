import { getTypeInfo } from '../checker/check-result.js';
import { expect } from 'chai';
import { join, resolve } from 'path';
import { parseTsCode } from './typescript-parser.js';
import { parseCode } from './parser.js';
import { checkTypes, ParsedDocuments } from '../checker/checker.js';
import { isFunctionType, typeToString } from '../checker/type-algebra.js';
import { ErrorCode } from '../compiler-errors.js';
import { createInMemoryHost, loadFile } from '../compiler/project-loader.js';
import { ParsedFile, ParseSingleDefinition, TypePurity } from '../syntax-tree.js';
import { reportAtCaller } from '../test-util.js';

describe('TypeScript Parser', () => {
	it('sollte Zeile/Spalte statt rohem Zeichen-Offset für die Position einer Funktionsdeklaration liefern', () => {
		const code = 'export function foo() {\n\treturn 1;\n}\n';
		const result = parseTsCode(code);
		const definition = result.expressions![0] as ParseSingleDefinition;
		expect(definition.name).to.deep.include({
			startRowIndex: 0,
			startColumnIndex: 16,
			endRowIndex: 0,
			endColumnIndex: 19,
		});
	});

	//#region Typannotationen

	/**
	 * Parst und prüft den TS-Code und liefert den Typ der Definition f als Text.
	 * Fehler dürfen keine entstehen: eine nicht übersetzbare Annotation fällt still auf Any zurück.
	 */
	function typeOfF(code: string): string | undefined {
		const parsed = parseCode(code, 'test.ts');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
		const definition = parsed.checked?.expressions?.find((expression): expression is ParseSingleDefinition =>
			expression.type === 'definition' && expression.name.name === 'f');
		const type = getTypeInfo(parsed.checkResult!, definition?.value)?.type;
		return type && typeToString(type, 0, 3);
	}

	const expectTypeOfF = reportAtCaller((code: string, result: string) => {
		expect(typeOfF(code)).to.equal(result);
	});
	describe('Rückgabetyp', () => {
		it('bigint', () => expectTypeOfF('export function f(): bigint { return 1n; }', '() ~> Integer'));
		it('number', () => expectTypeOfF('export function f(): number { return 1; }', '() ~> Float'));
		it('string', () => expectTypeOfF('export function f(): string { return ""; }', '() ~> Text'));
		it('boolean', () => expectTypeOfF('export function f(): boolean { return true; }', '() ~> Boolean'));
		it('void', () => expectTypeOfF('export function f(): void {}', '() ~> Empty'));
		it('any', () => expectTypeOfF('export function f(): any {}', '() ~> Any'));
		it('union mit undefined', () => expectTypeOfF('export function f(): bigint | undefined {}', '() ~> Or(Empty Integer)'));
		it('array', () => expectTypeOfF('export function f(): string[] {}', '() ~> List(Text)'));
		it('Array<T>', () => expectTypeOfF('export function f(): Array<bigint> {}', '() ~> List(Integer)'));
		it('array mit undefined', () => expectTypeOfF('export function f(): string[] | undefined {}', '() ~> Or(Empty List(Text))'));
		it('index signature', () => expectTypeOfF('export function f(): { [key: string]: any; } {}', '() ~> Dictionary(Any)'));
		it('index signature mit undefined', () => expectTypeOfF('export function f(): { [key: string]: any; } | undefined {}', '() ~> Or(Empty Dictionary(Any))'));
		it('Record', () => expectTypeOfF('export function f(): Record<string, number> {}', '() ~> Dictionary(Float)'));
		it('Objekt-Typliteral mit optionalem Feld und Error', () => {
			expectTypeOfF('export function f(): { main: string[] | undefined, extra?: bigint } | Error {}', `() ~> Or(
  [
    main: Or(Empty List(Text))
    extra?: Or(Empty Integer)
  ]
  Error
)`);
		});
		it('Literaltypen', () => expectTypeOfF('export function f(): \'a\' | 1n | 2 | true {}', '() ~> Or(§a§ 1 2f true)'));
		it('Klammertyp', () => expectTypeOfF('export function f(): (bigint) {}', '() ~> Integer'));
		it('ArrowFunction', () => expectTypeOfF('export const f = (): bigint => 1n;', '() ~> Integer'));
		it('ohne Annotation', () => expectTypeOfF('export function f() { return 1n; }', '() ~> Any'));
		it('generisch', () => expectTypeOfF('export function f<T>(): T {}', '() ~> Any'));
		it('Promise', () => expectTypeOfF('export function f(): Promise<number> {}', '() ~> Any'));
		it('Funktionstyp', () => expectTypeOfF('export function f(): () => void {}', '() ~> () :> Any'));
		it('Union mit nicht übersetzbarem Glied', () => expectTypeOfF('export function f(): bigint | Foo {}', '() ~> Any'));
		it('verschachtelt nicht übersetzbar', () => expectTypeOfF('export function f(): Foo[] {}', '() ~> List(Any)'));
	});

	describe('Parametertyp', () => {
		it('einfacher Parameter', () => expectTypeOfF('export function f(a: bigint) {}', '(a: Integer) ~> Any'));
		it('optionaler Parameter', () => {
			expectTypeOfF('export function f(a: bigint, b?: string) {}', '(\n  a: Integer\n  b: Or(Empty Text)\n) ~> Any');
		});
		it('optionaler Parameter mit Union', () => expectTypeOfF('export function f(a?: bigint | string) {}', '(a: Or(Empty Integer Text)) ~> Any'));
		it('Default mit Annotation', () => expectTypeOfF('export function f(a: bigint = 1n) {}', '(a: Or(Empty Integer)) ~> Any'));
		it('Default ohne Annotation', () => expectTypeOfF('export function f(a = 1n) {}', '(a: Any) ~> Any'));
		it('ohne Annotation', () => expectTypeOfF('export function f(a) {}', '(a: Any) ~> Any'));
		it('Callback', () => expectTypeOfF('export function f(cb: (x: any) => boolean) {}', '(cb: (x: Any) :> Boolean) ~> Any'));
		it('optionaler Callback', () => expectTypeOfF('export function f(cb?: () => void) {}', '(cb: Or(Empty () :> Any)) ~> Any'));
		it('Callback mit nicht übersetzbarem Parametertyp', () => expectTypeOfF('export function f(cb: (event: Event) => void) {}', '(cb: (event: Any) :> Any) ~> Any'));
		it('Callback mit optionalem und Rest-Parameter', () => {
			expectTypeOfF('export function f(cb: (a?: string, ...rest: bigint[]) => void) {}', `(
  cb: (
    a: Or(Empty Text)
    ...rest: Or(Empty List(Integer))
  ) :> Any
) ~> Any`);
		});
		// Ohne Namen lässt sich der Parameter nicht übersetzen, und weglassen würde die Positionen verschieben.
		it('Callback mit Destructuring bleibt ungetypt', () => expectTypeOfF('export function f(cb: ({ a }: { a: bigint }) => void) {}', '(cb: Any) ~> Any'));
		it('generischer Callback bleibt ungetypt', () => expectTypeOfF('export function f(cb: <T>(x: T) => T) {}', '(cb: Any) ~> Any'));
		// Ein Aufruf ohne Rest-Argumente kommt in JUL als Empty an, und TS kann das am
		// Rest-Parameter nicht mit | undefined annotieren - deshalb hier Empty zusätzlich.
		it('Rest-Parameter', () => expectTypeOfF('export function f(...args: bigint[]) {}', '(...args: Or(Empty List(Integer))) ~> Any'));
		it('Rest-Parameter nach Einzelparameter', () => {
			expectTypeOfF('export function f(a: string, ...args: bigint[]) {}', '(\n  a: Text\n  ...args: Or(Empty List(Integer))\n) ~> Any');
		});
		it('Rest-Parameter ohne Annotation', () => expectTypeOfF('export function f(...args) {}', '(...args: Any) ~> Any'));
		// this ist in TS eine reine Typangabe, kein Argument
		it('this-Parameter entfällt', () => expectTypeOfF('export function f(this: Window, a: bigint) {}', '(a: Integer) ~> Any'));
		it('ArrowFunction', () => expectTypeOfF('export const f = (a: bigint): bigint => a;', '(a: Integer) ~> Integer'));
		// Ein Destructuring-Parameter hat keinen Namen, TS ruft aber positional auf: weglassen würde die Positionen verschieben.
		it('Objekt-Destructuring behält die Position', () => {
			expectTypeOfF('export function f({ a }: any, b: string) {}', '(\n  arg1: Any\n  b: Text\n) ~> Any');
		});
		it('Array-Destructuring behält die Position', () => {
			expectTypeOfF('export function f([a]: any, b: string) {}', '(\n  arg1: Any\n  b: Text\n) ~> Any');
		});
	});

	// Das Leere ist in JUL undefined, ein JS-null erfüllt Empty nicht.
	describe('null in Typannotationen', () => {
		const expectNullError = reportAtCaller((code: string) => {
			const errors = parseTsCode(code).errors;
			expect(errors.map(error => error.code)).to.deep.equal([ErrorCode.nullNotAllowedInTypeScriptType]);
		});
		it('im Rückgabetyp', () => expectNullError('export function f(): string | null {}'));
		it('im Parametertyp', () => expectNullError('export function f(a: string | null) {}'));
		it('als Listenelement', () => expectNullError('export function f(a: (string | null)[]) {}'));
		it('im Callback-Parameter', () => expectNullError('export function f(cb: (a: string | null) => void) {}'));
		it('in einem Alias', () => expectNullError('type Name = string | null;\nexport function f(a: Name) {}'));
		it('undefined bleibt erlaubt', () => {
			expect(parseTsCode('export function f(a: string | undefined): bigint | undefined {}').errors).to.deep.equal([]);
		});
	});

	// Ein lokaler type-Alias steht für den Typ auf seiner rechten Seite.
	describe('Typ-Aliase', () => {
		it('Alias auf einen Funktionstyp als Parametertyp', () => {
			expectTypeOfF(
				'type Listener = (urlHash: string | undefined) => void;\nexport function f(callback: Listener): void {}',
				'(callback: (urlHash: Or(Empty Text)) :> Any) ~> Empty');
		});
		it('Alias auf eine String-Union als Parametertyp', () => {
			expectTypeOfF(
				"type TableName = 'decks' | 'games';\nexport function f(tableName: TableName): void {}",
				'(tableName: Or(§decks§ §games§)) ~> Empty');
		});
	});

	// Ein Typparameter im Rückgabetyp wird aus dem ersten Parameter hergeleitet, in dem er vorkommt.
	describe('Generics', () => {
		it('T[] | undefined', () => {
			expectTypeOfF(
				'export function f<T>(a: T[] | undefined): T[] | undefined {}',
				'(a: Or(Empty List(Any))) ~> Or(Empty List(TypeOf(a)/ElementType))');
		});
		it('T[]', () => {
			expectTypeOfF(
				'export function f<T>(a: T[]): T[] {}',
				'(a: List(Any)) ~> List(TypeOf(a)/ElementType)');
		});
		it('T direkt', () => expectTypeOfF('export function f<T>(a: T): T {}', '(a: Any) ~> TypeOf(a)'));
		it('T als Listenelement im Rückgabetyp', () => {
			expectTypeOfF(
				'export function f<T>(a: T[]): T {}',
				'(a: List(Any)) ~> TypeOf(a)/ElementType');
		});
		it('zweiter Parameter liefert T', () => {
			expectTypeOfF(
				'export function f<T>(a: bigint, b: T[]): T[] {}',
				'(\n  a: Integer\n  b: List(Any)\n) ~> List(TypeOf(b)/ElementType)');
		});
		it('T nur im Rückgabetyp bleibt Any', () => expectTypeOfF('export function f<T>(a: bigint): T[] {}', '(a: Integer) ~> List(Any)'));
		it('T extends: Constraint als Parametertyp', () => {
			expectTypeOfF(
				'export function f<T extends string>(a: T[]): T[] {}',
				'(a: List(Text)) ~> List(TypeOf(a)/ElementType)');
		});

		// T im Callback-Parameter soll wie im Rückgabetyp aus dem Array-Parameter kommen, sonst
		// bekommt der Lambda-Parameter beim Aufruf Any statt des Elementtyps.
		it('T im Callback-Parameter kommt aus dem Array-Parameter', () => {
			expectTypeOfF(
				'export function f<T>(array: T[], predicate: (element: T) => boolean): bigint {}',
				'(\n  array: List(Any)\n  predicate: (element: TypeOf(array)/ElementType) :> Boolean\n) ~> Integer');
		});

		it('Aufruf mit direktem T liefert den Typ des Arguments', () => {
			const folder = resolve('/typescript-parser-test');
			const mainPath = join(folder, 'main.jul');
			const main = loadFile(mainPath, {}, createInMemoryHost({
				[mainPath]: '(f) = import(§./util.ts§)\nresult = f(§a§)',
				[join(folder, 'util.ts')]: 'export function f<T>(a: T): T { return a; }',
			})) as ParsedFile;
			expect(main.checked?.errors).to.deep.equal([]);
			const result = main.checked?.expressions?.find((expression): expression is ParseSingleDefinition =>
				expression.type === 'definition' && expression.name.name === 'result');
			const type = getTypeInfo(main.checkResult!, result?.value)?.type;
			expect(type && typeToString(type, 0, 3)).to.equal('§a§');
		});

		it('Aufruf liefert den Elementtyp des Arguments', () => {
			const folder = resolve('/typescript-parser-test');
			const mainPath = join(folder, 'main.jul');
			const documents: ParsedDocuments = {};
			const main = loadFile(mainPath, documents, createInMemoryHost({
				[mainPath]: '(f) = import(§./util.ts§)\nresult = f([§a§ §b§])',
				[join(folder, 'util.ts')]: 'export function f<T>(a: T[] | undefined): T[] | undefined { return a; }',
			})) as ParsedFile;
			expect(main.checked?.errors).to.deep.equal([]);
			const result = main.checked?.expressions?.find((expression): expression is ParseSingleDefinition =>
				expression.type === 'definition' && expression.name.name === 'result');
			const type = getTypeInfo(main.checkResult!, result?.value)?.type;
			expect(type && typeToString(type, 0, 3)).to.equal('Or(Empty List(Or(§a§ §b§)))');
		});

		it('Aufruf liefert den Elementtyp eines map-Ergebnisses über eine mögliche leere Liste', () => {
			const folder = resolve('/typescript-parser-test');
			const mainPath = join(folder, 'main.test.jul');
			const main = loadFile(mainPath, {}, createInMemoryHost({
				[mainPath]: '(f) = import(§./util.ts§)\ng = (texts: Or([] List(Text))) =>\n\tf(texts.map((value) => 1))\nh = (deck: [main: Or([] List(Text))]) =>\n\tg(deck/main)\nsource = assume([] [main: Or([] List(Text))])\nresult = h(source)',
				[join(folder, 'util.ts')]: 'export function f<T>(a: T[] | undefined): T[] | undefined { return a; }',
			})) as ParsedFile;
			expect(main.checked?.errors).to.deep.equal([]);
			const h = main.checked?.expressions?.find((expression): expression is ParseSingleDefinition =>
				expression.type === 'definition' && expression.name.name === 'result');
			const type = getTypeInfo(main.checkResult!, h?.value)?.type;
			expect(type && typeToString(type, 0, 3)).to.equal('Or(Empty List(1))');
		});

		it('Aufruf liefert den Elementtyp eines Dictionary-Arguments', () => {
			const folder = resolve('/typescript-parser-test');
			const mainPath = join(folder, 'main.test.jul');
			const main = loadFile(mainPath, {}, createInMemoryHost({
				[mainPath]: '(f) = import(§./util.ts§)\nsource = assume([] Dictionary(Integer))\nresult = f(source §a§)',
				[join(folder, 'util.ts')]: 'export function f<T>(a: { [key: string]: T; } | undefined, key: string): { [key: string]: T; } | undefined { return a; }',
			})) as ParsedFile;
			expect(main.checked?.errors).to.deep.equal([]);
			const result = main.checked?.expressions?.find((expression): expression is ParseSingleDefinition =>
				expression.type === 'definition' && expression.name.name === 'result');
			const type = getTypeInfo(main.checkResult!, result?.value)?.type;
			expect(type && typeToString(type, 0, 3)).to.equal('Or(Empty Dictionary(Integer))');
		});
	});

	it('JUL-Aufruf mit falschem Argumenttyp wird gemeldet', () => {
		const folder = resolve('/typescript-parser-test');
		const mainPath = join(folder, 'main.jul');
		const documents: ParsedDocuments = {};
		const main = loadFile(mainPath, documents, createInMemoryHost({
			[mainPath]: '(double) = import(§./util.ts§)\nwrong = double(§x§)',
			[join(folder, 'util.ts')]: 'export function double(a: bigint): bigint { return a * 2n; }',
		}));
		expect(typeof main).to.not.equal('string');
		expect((main as ParsedFile).checked?.errors.map(error => error.code)).to.deep.equal([ErrorCode.argumentTypeMismatch]);
	});

	/**
	 * Lädt main.jul, das f aus util.ts importiert.
	 */
	function loadMainWithImport(tsCode: string, julCode: string): ParsedFile {
		const folder = resolve('/typescript-parser-test');
		const mainPath = join(folder, 'main.jul');
		const documents: ParsedDocuments = {};
		const main = loadFile(mainPath, documents, createInMemoryHost({
			[mainPath]: `(f) = import(§./util.ts§)
${julCode}`,
			[join(folder, 'util.ts')]: tsCode,
		}));
		expect(typeof main).to.not.equal('string');
		return main as ParsedFile;
	}

	const expectImportErrors = reportAtCaller((tsCode: string, julCode: string, errorCodes: ErrorCode[]) => {
		expect(loadMainWithImport(tsCode, julCode).checked?.errors.map(error => error.code)).to.deep.equal(errorCodes);
	});
	describe('Callback aus JUL', () => {
		const listener = 'export function f(listener: (value: string) => void): void {}';
		it('passender Callback', () => expectImportErrors(listener, 'x = f((value) => value)', []));
		it('weniger Parameter', () => expectImportErrors(listener, 'x = f(() => 1)', []));
		// void am Callback: der Rückgabewert wird ignoriert
		it('Rückgabewert bei void', () => expectImportErrors(listener, 'x = f((value: Text) => 1)', []));
		// Die Parameternamen gehören zum Typ wie bei den Callbacks der core-lib.
		it('anderer Parametername', () => expectImportErrors(listener, 'x = f((v) => v)', [ErrorCode.argumentTypeMismatch]));
		it('falscher Parametertyp', () => expectImportErrors(listener, 'x = f((value: Integer) => value)', [ErrorCode.argumentTypeMismatch]));
		// Kontravarianz: der Callback bekommt jeden Text, darf also nicht weniger annehmen.
		it('engerer Parametertyp', () => expectImportErrors(listener, 'x = f((value: Or(§ok§ §cancel§)) => value)', [ErrorCode.argumentTypeMismatch]));
		// Der ungetypte Parameter bekommt Text aus der TS-Deklaration.
		it('Parametertyp aus der Deklaration', () => expectImportErrors(listener, 'x = f((value) => add(value 1))', [ErrorCode.argumentTypeMismatch]));
		it('keine Funktion', () => expectImportErrors(listener, 'x = f(1)', [ErrorCode.argumentTypeMismatch]));
	});

	//#endregion Typannotationen

	//#region Purity

	function purityOfDefinition(file: ParsedFile, name: string): TypePurity | undefined {
		const definition = file.checked?.expressions?.find((expression): expression is ParseSingleDefinition =>
			expression.type === 'definition' && expression.name.name === name);
		const type = getTypeInfo(file.checkResult!, definition?.value)?.type;
		return type && isFunctionType(type) ? type.purity : undefined;
	}

	function checkTs(code: string): ParsedFile {
		const parsed = parseCode(code, 'test.ts');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
		return parsed;
	}

	const expectPurityOfF = reportAtCaller((code: string, purity: TypePurity) => {
		expect(purityOfDefinition(checkTs(code), 'f')).to.equal(purity);
	});
	const expectPurityInMain = reportAtCaller((tsCode: string, julCode: string, purity: TypePurity) => {
		expect(purityOfDefinition(loadMainWithImport(tsCode, julCode), 'g')).to.equal(purity);
	});
	describe('Purity aus JSDoc', () => {
		it('ohne @pure unrein', () => expectPurityOfF('export function f(a: bigint): bigint { return a; }', 'impure'));
		it('@pure', () => expectPurityOfF('/** @pure */\nexport function f(a: bigint): bigint { return a; }', 'pure'));
		it('@pure ohne Parameter', () => expectPurityOfF('/** @pure */\nexport function f(): bigint { return 1n; }', 'pure'));
		it('@pure an const', () => expectPurityOfF('/** @pure */\nexport const f = (a: bigint): bigint => a;', 'pure'));
		it('@pure neben Beschreibung und Tags', () => {
			expectPurityOfF('/**\n * Verdoppelt\n * @pure\n * @param a der Wert\n */\nexport function f(a: bigint): bigint { return a; }', 'pure');
		});
		it('anderes Tag macht nicht rein', () => expectPurityOfF('/** @deprecated */\nexport function f(a: bigint): bigint { return a; }', 'impure'));
		it('Zeilenkommentar macht nicht rein', () => expectPurityOfF('// @pure\nexport function f(a: bigint): bigint { return a; }', 'impure'));
		// Rein heißt dann nur: ruft nichts Unreines außer den übergebenen Funktionen auf.
		it('@pure mit Callback ist bedingt rein', () => {
			expectPurityOfF('/** @pure */\nexport function f(cb: (x: bigint) => bigint): bigint { return cb(1n); }', 'pureIfArgsPure');
		});
		it('@pure mit optionalem Callback ist bedingt rein', () => {
			expectPurityOfF('/** @pure */\nexport function f(cb?: () => void) {}', 'pureIfArgsPure');
		});
		// Any kann eine Funktion sein.
		it('@pure mit Any-Parameter ist bedingt rein', () => expectPurityOfF('/** @pure */\nexport function f(a: any) {}', 'pureIfArgsPure'));
		it('@pure mit Rest-Parameter ohne Annotation ist bedingt rein', () => expectPurityOfF('/** @pure */\nexport function f(...args) {}', 'pureIfArgsPure'));
		it('Callback-Parameter bleibt unbestimmt', () => {
			const parsed = checkTs('export function f(cb: (x: bigint) => bigint) {}');
			const definition = parsed.checked?.expressions?.find((expression): expression is ParseSingleDefinition =>
				expression.type === 'definition' && expression.name.name === 'f');
			const type = getTypeInfo(parsed.checkResult!, definition?.value)?.type;
			const paramsType = type && isFunctionType(type) ? type.ParamsType : undefined;
			const callbackType = paramsType?.julType === 'parameters' ? paramsType.singleNames[0]?.type : undefined;
			expect(callbackType && isFunctionType(callbackType) ? callbackType.purity : undefined).to.equal('unknown');
		});
		it('Anzeige mit @pure', () => expectTypeOfF('/** @pure */\nexport function f(a: bigint): bigint { return a; }', '(a: Integer) -> Integer'));
		it('@pure erscheint nicht in der Beschreibung', () => {
			const parsed = parseCode('/**\n * Verdoppelt\n * @pure\n */\nexport function f(a: bigint) {}', 'test.ts');
			expect(parsed.syntax.symbols.f?.description).to.equal('Verdoppelt');
		});
	});

	describe('Purity beim Aufruf aus JUL', () => {
		const impure = 'export function f(a: bigint): bigint { return a; }';
		const pure = '/** @pure */\nexport function f(a: bigint): bigint { return a; }';
		const pureWithCallback = '/** @pure */\nexport function f(cb: () => bigint): bigint { return cb(); }';
		it('Aufrufer einer unreinen Funktion ist unrein', () => expectPurityInMain(impure, 'g = () => f(1)', 'impure'));
		it('Aufrufer einer @pure-Funktion ist rein', () => expectPurityInMain(pure, 'g = () => f(1)', 'pure'));
		it('-> über unreiner Funktion', () => expectImportErrors(impure, 'g = () -> Any => f(1)', [ErrorCode.purityMismatch]));
		it('-> über @pure-Funktion', () => expectImportErrors(pure, 'g = () -> Any => f(1)', []));
		it('@pure mit reinem Callback ist rein', () => expectPurityInMain(pureWithCallback, 'g = () => f(() => 1)', 'pure'));
		it('@pure mit unreinem Callback ist unrein', () => expectPurityInMain(pureWithCallback, 'g = () => f(() => log(1))', 'impure'));
	});

	//#endregion Purity

	//#region Beschreibung

	const expectDescriptionOfF = reportAtCaller((code: string, description: string | undefined) => {
		const parsed = parseCode(code, 'test.ts');
		expect(parsed.syntax.symbols.f?.description).to.equal(description);
	});
	describe('Beschreibung aus JSDoc', () => {
		it('Funktion', () => expectDescriptionOfF('/**\n * Erste Zeile\n * zweite Zeile\n */\nexport function f() {}', 'Erste Zeile\nzweite Zeile'));
		it('const', () => expectDescriptionOfF('/**\n * Beschreibung\n */\nexport const f = () => 1;', 'Beschreibung'));
		it('einzeilig', () => expectDescriptionOfF('/** Beschreibung */\nexport function f() {}', 'Beschreibung'));
		it('Tags bleiben als Text erhalten', () => {
			expectDescriptionOfF('/**\n * Beschreibung\n * @param a der Wert\n * @returns nichts\n */\nexport function f(a: bigint) {}', 'Beschreibung\n@param a der Wert\n@returns nichts');
		});
		it('nur der letzte JSDoc-Block', () => expectDescriptionOfF('/** alt */\n/** neu */\nexport function f() {}', 'neu'));
		it('CRLF', () => expectDescriptionOfF('/**\r\n * Erste Zeile\r\n * zweite Zeile\r\n */\r\nexport function f() {}', 'Erste Zeile\nzweite Zeile'));
		it('Zeilenkommentar zählt nicht', () => expectDescriptionOfF('// Notiz\nexport function f() {}', undefined));
		it('Blockkommentar zählt nicht', () => expectDescriptionOfF('/* Notiz */\nexport function f() {}', undefined));
		it('ohne Kommentar', () => expectDescriptionOfF('export function f() {}', undefined));
	});

	//#endregion Beschreibung

	//#region default-Export

	const expectHasDefaultExport = reportAtCaller((code: string, hasDefaultExport: boolean) => {
		expect(parseTsCode(code).hasDefaultExport).to.equal(hasDefaultExport);
	});

	it('export default mit Wert', () => expectHasDefaultExport('export default 5;', true));
	it('export default function', () => expectHasDefaultExport('export default function f() {}', true));
	it('export default class', () => expectHasDefaultExport('export default class A {}', true));
	it('export { x as default }', () => expectHasDefaultExport('const x = 1;\nexport { x as default };', true));
	it('nur benannte Exporte', () => expectHasDefaultExport('export const a = 1;\nexport function f() {}', false));
	it('export = ist kein default-Export', () => expectHasDefaultExport('export = 5;', false));

	//#endregion default-Export

	//#region Importe

	/**
	 * Die Importe, die der Parser in fremdem Code einsammelt, als specifier und kind, dazu die
	 * Spalten der Fundstelle in Zeile 0.
	 */
	const expectForeignImports = reportAtCaller((
		code: string,
		imports: { specifier: string; kind: 'import' | 'require'; startColumnIndex: number; endColumnIndex: number; }[],
	) => {
		const parsed = parseCode(code, 'test.ts');
		expect(parsed.syntax.errors).to.deep.equal([]);
		expect(parsed.foreignImports?.map(foreignImport => ({
			specifier: foreignImport.specifier,
			kind: foreignImport.kind,
			startColumnIndex: foreignImport.source.startColumnIndex,
			endColumnIndex: foreignImport.source.endColumnIndex,
		}))).to.deep.equal(imports);
	});

	describe('Importe', () => {
		it('import from', () => expectForeignImports('import { a } from \'./a.js\';', [
			{ specifier: './a.js', kind: 'import', startColumnIndex: 18, endColumnIndex: 26 },
		]));
		it('import nur für Seiteneffekte', () => expectForeignImports('import \'./a.js\';', [
			{ specifier: './a.js', kind: 'import', startColumnIndex: 7, endColumnIndex: 15 },
		]));
		it('export from', () => expectForeignImports('export { a } from \'./a.js\';', [
			{ specifier: './a.js', kind: 'import', startColumnIndex: 18, endColumnIndex: 26 },
		]));
		it('export * from', () => expectForeignImports('export * from \'./a.js\';', [
			{ specifier: './a.js', kind: 'import', startColumnIndex: 14, endColumnIndex: 22 },
		]));
		it('import type zählt nicht', () => expectForeignImports('import type { A } from \'./a.js\';', []));
		it('export type zählt nicht', () => expectForeignImports('export type { A } from \'./a.js\';', []));
		it('import = require', () => expectForeignImports('import a = require(\'./a.js\');', [
			{ specifier: './a.js', kind: 'require', startColumnIndex: 19, endColumnIndex: 27 },
		]));
		it('require', () => expectForeignImports('const a = require(\'./a.js\');', [
			{ specifier: './a.js', kind: 'require', startColumnIndex: 18, endColumnIndex: 26 },
		]));
		it('import()', () => expectForeignImports('const a = import(\'./a.js\');', [
			{ specifier: './a.js', kind: 'import', startColumnIndex: 17, endColumnIndex: 25 },
		]));
		it('require in einer Funktion', () => expectForeignImports('function f() { return require(\'a\'); }', [
			{ specifier: 'a', kind: 'require', startColumnIndex: 30, endColumnIndex: 33 },
		]));
		it('Template ohne Platzhalter', () => expectForeignImports('const a = require(`a`);', [
			{ specifier: 'a', kind: 'require', startColumnIndex: 18, endColumnIndex: 21 },
		]));
		it('import type() ist ein Typ, kein Import', () => expectForeignImports('let a: typeof import(\'a\');', []));
		it('ein Import je Fundstelle, in Reihenfolge', () => expectForeignImports('import \'b\'; import \'a\'; import \'b\';', [
			{ specifier: 'b', kind: 'import', startColumnIndex: 7, endColumnIndex: 10 },
			{ specifier: 'a', kind: 'import', startColumnIndex: 19, endColumnIndex: 22 },
			{ specifier: 'b', kind: 'import', startColumnIndex: 31, endColumnIndex: 34 },
		]));

		const expectDynamicImportError = reportAtCaller((code: string, startColumnIndex: number, endColumnIndex: number) => {
			const parsed = parseCode(code, 'test.ts');
			expect(parsed.syntax.errors).to.deep.equal([{
				code: ErrorCode.dynamicImportNotAllowed,
				message: 'dynamic import not allowed',
				startRowIndex: 0,
				startColumnIndex: startColumnIndex,
				endRowIndex: 0,
				endColumnIndex: endColumnIndex,
			}]);
			expect(parsed.foreignImports).to.deep.equal([]);
		});
		it('require mit berechnetem Pfad', () => expectDynamicImportError('const a = require(name);', 18, 22));
		it('import() mit berechnetem Pfad', () => expectDynamicImportError('const a = import(`./${name}.js`);', 17, 31));
		it('require ohne Argument', () => expectDynamicImportError('const a = require();', 10, 19));
	});

	//#endregion Importe
});
