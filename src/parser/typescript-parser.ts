import { ForeignImport, ImportKind, Name, ParseDictionaryTypeLiteral, ParseExpression, ParseFunctionCall, ParseNestedReference, ParseParameterField, ParseParameterFields, ParseReference, ParseSingleDictionaryTypeField, ParseValueExpression, ParsedExpressions, Purity, SymbolTable, createSymbolTable } from '../syntax-tree.js';
import { isDefined, NonEmptyArray } from '../util.js';
import { CompilerError, ErrorCode, Positioned } from '../compiler-errors.js';
import type { ArrowFunction, BindingName, CallExpression, StringLiteralLike, FunctionDeclaration, FunctionTypeNode, IndexSignatureDeclaration, LiteralTypeNode, Node, NodeArray, NumericLiteral, ParameterDeclaration, ParenthesizedTypeNode, PropertySignature, SourceFile, StringLiteral, TypeLiteralNode, TypeNode, TypeOperatorNode, TypeReferenceNode, UnionTypeNode, VariableStatement, ArrayTypeNode, TypeParameterDeclaration, TypeAliasDeclaration } from 'typescript';
import { createParseFunctionLiteral, createParseFunctionTypeLiteral, createParseParameters, fillSymbolTableWithFields } from './parser-utils.js';
import { getTypeScript } from '../typescript-module.js';

/**
 * Das TypeScript-Paket, gesetzt beim Eintritt in parseTsCode (siehe typescript-module.ts).
 */
let ts: ReturnType<typeof getTypeScript>;

export function parseTsCode(code: string, filePath = 'todo.ts'): ParsedExpressions & { hasDefaultExport: boolean; foreignImports: ForeignImport[]; } {
	ts = getTypeScript();
	// Parent-Pointer braucht ts.getJSDocCommentsAndTags
	// Auch .js wird als TS geparst, der Dateiname dient nur der Anzeige in Meldungen.
	const tsAst = ts.createSourceFile(filePath, code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
	const errors: CompilerError[] = [];
	const julExpressions = tsAst.statements.map(tsNode =>
		tsNodeToJulAst(tsNode, tsAst, errors))
		.filter(isDefined);
	return {
		expressions: julExpressions,
		errors: errors,
		hasDefaultExport: tsAst.statements.some(isDefaultExport),
		foreignImports: collectForeignImports(tsAst, errors),
	};
}

/**
 * Die Importe einer schon geparsten Datei, für den Bundler, der npm-Pakete übersetzt, ohne sie zu
 * laden. Siehe collectForeignImports.
 */
export function getForeignImports(sourceFile: SourceFile): { foreignImports: ForeignImport[]; errors: CompilerError[]; } {
	ts = getTypeScript();
	const errors: CompilerError[] = [];
	return { foreignImports: collectForeignImports(sourceFile, errors), errors: errors };
}

/**
 * Die Importe der Datei in Reihenfolge, über den ganzen Baum (require und import() auch in
 * Funktionen). Typ-Importe fallen beim Übersetzen weg und zählen nicht. Ein Pfad, der kein Literal
 * ist, lässt sich nicht bündeln: dynamicImportNotAllowed wie in JUL.
 */
function collectForeignImports(sourceFile: SourceFile, errors: CompilerError[]): ForeignImport[] {
	const foreignImports: ForeignImport[] = [];
	const addImport = (specifier: StringLiteralLike, kind: ImportKind): void => {
		foreignImports.push({
			specifier: specifier.text,
			kind: kind,
			source: getPositionFromTsNode(specifier, sourceFile),
		});
	};
	const visit = (node: Node): void => {
		if (ts.isImportDeclaration(node)) {
			if (node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword
				&& ts.isStringLiteral(node.moduleSpecifier)) {
				addImport(node.moduleSpecifier, 'import');
			}
			return;
		}
		if (ts.isExportDeclaration(node)) {
			if (!node.isTypeOnly
				&& node.moduleSpecifier
				&& ts.isStringLiteral(node.moduleSpecifier)) {
				addImport(node.moduleSpecifier, 'import');
			}
			return;
		}
		if (ts.isImportEqualsDeclaration(node)) {
			if (!node.isTypeOnly
				&& ts.isExternalModuleReference(node.moduleReference)
				&& ts.isStringLiteral(node.moduleReference.expression)) {
				addImport(node.moduleReference.expression, 'require');
			}
			return;
		}
		if (ts.isCallExpression(node)) {
			const kind = getImportCallKind(node);
			if (kind) {
				const argument = node.arguments[0];
				if (argument && ts.isStringLiteralLike(argument)) {
					addImport(argument, kind);
				}
				else {
					errors.push({
						code: ErrorCode.dynamicImportNotAllowed,
						message: 'dynamic import not allowed',
						...getPositionFromTsNode(argument ?? node, sourceFile),
					});
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	ts.forEachChild(sourceFile, visit);
	return foreignImports;
}

/**
 * import(...) und require(...), sonst undefined.
 */
function getImportCallKind(call: CallExpression): ImportKind | undefined {
	if (call.expression.kind === ts.SyntaxKind.ImportKeyword) {
		return 'import';
	}
	return ts.isIdentifier(call.expression) && call.expression.text === 'require'
		? 'require'
		: undefined;
}

/**
 * export default …, export default function/class … und export { x as default }.
 */
function isDefaultExport(statement: Node): boolean {
	if (ts.isExportAssignment(statement)) {
		// export = … ist CommonJS
		return !statement.isExportEquals;
	}
	if (ts.isExportDeclaration(statement)) {
		const exportClause = statement.exportClause;
		return !!exportClause
			&& ts.isNamedExports(exportClause)
			&& exportClause.elements.some(element => element.name.text === 'default');
	}
	return ts.canHaveModifiers(statement)
		&& !!ts.getModifiers(statement)?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword);
}

function tsNodeToJulAst(tsNode: Node, sourceFile: SourceFile, errors: CompilerError[]): ParseExpression | undefined {
	const position = getPositionFromTsNode(tsNode, sourceFile);
	switch (tsNode.kind) {
		case ts.SyntaxKind.NumericLiteral: {
			const numericLiteral = tsNode as NumericLiteral;
			return {
				type: 'float',
				value: +numericLiteral.text,
				...position,
			};
		}
		case ts.SyntaxKind.StringLiteral: {
			const stringLiteral = tsNode as StringLiteral;
			return {
				type: 'text',
				values: [{
					type: 'textToken',
					value: stringLiteral.text,
				}],
				...position,
			};
		}
		case ts.SyntaxKind.NullKeyword:
			return {
				type: 'empty',
				...position,
			};
		case ts.SyntaxKind.ArrowFunction: {
			const arrowFunction = tsNode as ArrowFunction;
			return tsFunctionToJulAst(position, arrowFunction, arrowFunction.typeParameters, arrowFunction.parameters, arrowFunction.type, sourceFile, errors);
		}
		case ts.SyntaxKind.EmptyStatement:
			return undefined;
		case ts.SyntaxKind.VariableStatement: {
			const variableStatement = tsNode as VariableStatement;
			// Nicht exportierte Konstanten sind von außen nicht sichtbar und müssen nicht übersetzt werden.
			if (!variableStatement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
				return undefined;
			}
			const test = variableStatement.declarationList.declarations.map(declaration => {
				return {
					name: tsNameToJulName(declaration.name, sourceFile),
					value: declaration.initializer && tsNodeToJulAst(declaration.initializer, sourceFile, errors),
				};
			});
			const test1 = test[0]!;
			if (!test1.value
				|| !test1.name) {
				return undefined;
			}
			return {
				type: 'definition',
				description: getJsDocDescription(variableStatement, sourceFile),
				name: test1.name,
				value: test1.value as any,
				...position,
			};
		}
		case ts.SyntaxKind.FunctionDeclaration: {
			const functionDeclaration = tsNode as FunctionDeclaration;
			const tsName = functionDeclaration.name;
			if (!tsName) {
				return undefined;
			}
			const julName = tsNameToJulName(tsName, sourceFile);
			if (!julName) {
				return undefined;
			}
			return {
				type: 'definition',
				description: getJsDocDescription(functionDeclaration, sourceFile),
				name: julName,
				value: tsFunctionToJulAst(position, functionDeclaration, functionDeclaration.typeParameters, functionDeclaration.parameters, functionDeclaration.type, sourceFile, errors),
				...position,
			};
		}
		case ts.SyntaxKind.TypeAliasDeclaration:
			reportNullInType((tsNode as TypeAliasDeclaration).type, sourceFile, errors);
			return undefined;
		default:
			return undefined;
	}
}

/**
 * Der Text des letzten JSDoc-Blocks vor dem Node, ohne Kommentarzeichen. Tags bleiben als
 * Textzeilen stehen. Gewöhnliche Kommentare (// und /* *\/) sind keine Beschreibung.
 */
function getJsDocDescription(tsNode: Node, sourceFile: SourceFile): string | undefined {
	const jsDoc = ts.getJSDocCommentsAndTags(tsNode)
		.filter(jsDocOrTag => jsDocOrTag.kind === ts.SyntaxKind.JSDoc)
		.at(-1);
	if (!jsDoc) {
		return undefined;
	}
	const description = jsDoc.getText(sourceFile)
		// ohne /** und */
		.slice(3, -2)
		.split(/\r?\n/)
		.map(row => row.replace(/^\s*\* ?/, ''))
		// @pure ist eine Aussage für den Checker, keine Beschreibung
		.filter(row => row.trim() !== '@pure')
		.join('\n')
		.trim();
	return description || undefined;
}

function tsFunctionToJulAst(
	position: Positioned,
	tsFunction: Node,
	typeParameters: NodeArray<TypeParameterDeclaration> | undefined,
	parameters: NodeArray<ParameterDeclaration>,
	returnType: TypeNode | undefined,
	sourceFile: SourceFile,
	errors: CompilerError[],
) {
	parameters.forEach(parameter => parameter.type && reportNullInType(parameter.type, sourceFile, errors));
	if (returnType) {
		reportNullInType(returnType, sourceFile, errors);
	}
	return createParseFunctionLiteral(
		tsParametersToJulParameters(
			parameters,
			position,
			sourceFile,
			errors,
			typeParameters && (parameterIndex => new Map([
				...getParameterTypeParameters(typeParameters, sourceFile, errors),
				// T im Parametertyp kommt aus einem früheren Parameter, sonst bekäme z.B. der
				// Callback (element: T) => ... beim Aufruf Any statt des Elementtyps
				...getReturnTypeParameters(typeParameters, parameters.slice(0, parameterIndex)),
			]))),
		// Die Annotation wird ungeprüft übernommen. Der Checker fällt auf sie zurück, weil der
		// Dummy-Rumpf nur Any liefert.
		returnType && withTypeParameters(
			typeParameters && getReturnTypeParameters(typeParameters, parameters),
			() => tsTypeToJulType(returnType, sourceFile, errors)),
		// TODO body, errors,
		// erstmal dummy body native(Any [...]) damit returnType = Any inferred wird
		[
			{
				type: 'functionCall',
				functionExpression: {
					type: 'reference',
					name: {
						type: 'name',
						name: 'native',
						...position,
					},
					...position,
				},
				arguments: {
					type: 'list',
					values: [
						{
							type: 'reference',
							name: {
								type: 'name',
								name: 'Any',
								...position,
							},
							...position,
						},
						{
							type: 'text',
							values: [
								{
									type: 'textToken',
									value: '[...]'
								}
							],
							...position,
						}
					],
					...position,
				},
				...position,
			}
		],
		position,
		errors,
		getTsFunctionPurity(tsFunction),
	);
}

/**
 * Eine TS-Funktion gilt als unrein, außer ihr JSDoc trägt @pure. Die Zusicherung wird nicht
 * geprüft, den Rumpf sieht der Checker nicht. Kann ein Parameter eine Funktion aufnehmen, macht
 * der Checker aus @pure ein pureIfArgsPure.
 */
function getTsFunctionPurity(tsFunction: Node): Purity {
	return ts.getJSDocTags(tsFunction).some(tag => tag.tagName.text === 'pure')
		? 'pure'
		: 'impure';
}

function tsParametersToJulParameters(
	tsParameters: NodeArray<ParameterDeclaration>,
	position: Positioned,
	sourceFile: SourceFile,
	errors: CompilerError[],
	getTypeParameters?: (parameterIndex: number) => TypeParameterReplacements,
): ParseParameterFields {
	const singleFields: ParseParameterField[] = [];
	let rest: ParseParameterField | undefined;
	tsParameters.forEach(tsParameter => {
		// Ein Destructuring-Parameter hat keinen Namen, TS ruft aber positional auf: Weglassen würde
		// die folgenden Parameter verschieben. Er heißt deshalb nach seiner Position (ab 1).
		const julName = isTsBindingPattern(tsParameter.name)
			? {
				type: 'name' as const,
				name: `arg${singleFields.length + 1}`,
				...getPositionFromTsNode(tsParameter.name, sourceFile),
			}
			: tsNameToJulName(tsParameter.name, sourceFile);
		// this ist in TS eine reine Typangabe, kein Argument
		if (!julName
			|| julName.name === 'this') {
			return;
		}
		const julParameter: ParseParameterField = {
			type: 'parameter',
			name: julName,
			typeGuard: getTypeParameters
				? withTypeParameters(
					getTypeParameters(tsParameters.indexOf(tsParameter)),
					() => tsParameterToJulType(tsParameter, sourceFile, errors))
				: tsParameterToJulType(tsParameter, sourceFile, errors),
			...getPositionFromTsNode(tsParameter, sourceFile),
		};
		if (tsParameter.dotDotDotToken) {
			rest = julParameter;
		}
		else {
			singleFields.push(julParameter);
		}
	});
	return createParseParameters(singleFields, rest, position, errors);
}

/**
 * Die Annotation wird ungeprüft übernommen. Lässt sie sich nicht übersetzen, bleibt der Parameter
 * ungetypt.
 */
function tsParameterToJulType(
	tsParameter: ParameterDeclaration,
	sourceFile: SourceFile,
	errors: CompilerError[],
): ParseValueExpression | undefined {
	const tsType = tsParameter.type;
	const julType = tsType && tsTypeToJulType(tsType, sourceFile, errors);
	if (!julType) {
		return undefined;
	}
	// Ein Aufruf ohne Rest-Argumente kommt in JUL als Empty an, und am Rest-Parameter kann TS das
	// nicht mit | undefined annotieren. Optional und mit Default darf das Argument fehlen.
	return tsParameter.dotDotDotToken
		|| tsParameter.questionToken
		|| tsParameter.initializer
		? orEmpty(julType, tsType, sourceFile, errors)
		: julType;
}

//#region Generics

type TypeParameterReplacements = Map<string, (position: Positioned) => ParseValueExpression>;

/**
 * Ersetzt beim Übersetzen einer Typannotation die Typparameter (T) durch ihre Übersetzung. Ein
 * Typparameter ohne Eintrag bleibt unübersetzbar und fällt auf Any zurück.
 */
let activeTypeParameters: TypeParameterReplacements | undefined;

function withTypeParameters<R>(replacements: TypeParameterReplacements | undefined, translate: () => R): R {
	const previous = activeTypeParameters;
	activeTypeParameters = replacements;
	try {
		return translate();
	}
	finally {
		activeTypeParameters = previous;
	}
}

/**
 * In den Parametertypen steht T für seinen Constraint, ohne Constraint für Any.
 */
function getParameterTypeParameters(
	typeParameters: NodeArray<TypeParameterDeclaration>,
	sourceFile: SourceFile,
	errors: CompilerError[],
): TypeParameterReplacements {
	const replacements: TypeParameterReplacements = new Map();
	typeParameters.forEach(typeParameter => {
		const tsConstraint = typeParameter.constraint;
		const constraint = tsConstraint
			&& withTypeParameters(undefined, () => tsTypeToJulType(tsConstraint, sourceFile, errors));
		replacements.set(typeParameter.name.text, position =>
			constraint ?? createReference('Any', position));
	});
	return replacements;
}

/**
 * Im Rückgabetyp wird T aus dem ersten Parameter hergeleitet, in dem es vorkommt:
 * `T[]` wird zu `TypeOf(array)/ElementType`. Kommt T in keinem Parameter vor, bleibt es unübersetzbar.
 */
function getReturnTypeParameters(
	typeParameters: NodeArray<TypeParameterDeclaration>,
	parameters: readonly ParameterDeclaration[],
): TypeParameterReplacements {
	const replacements: TypeParameterReplacements = new Map();
	typeParameters.forEach(typeParameter => {
		const typeParameterName = typeParameter.name.text;
		for (const parameter of parameters) {
			if (parameter.name.kind !== ts.SyntaxKind.Identifier
				|| parameter.name.text === 'this'
				|| parameter.dotDotDotToken
				|| !parameter.type) {
				continue;
			}
			const path = findTypeParameterPath(parameter.type, typeParameterName);
			if (path) {
				const parameterName = parameter.name.text;
				replacements.set(typeParameterName, position => {
					let expression: ParseValueExpression = createCall('TypeOf', [createReference(parameterName, position)], position);
					path.forEach(key => {
						const nestedReference: ParseNestedReference = {
							type: 'nestedReference',
							source: expression,
							nestedKey: { type: 'name', name: key, ...position },
							...position,
						};
						expression = nestedReference;
					});
					return expression;
				});
				return;
			}
		}
	});
	return replacements;
}

/**
 * Der Pfad von außen nach innen, der in einem Wert vom Typ tsType zu T führt, oder undefined,
 * wenn T dort nicht eindeutig steckt. Ein Union zählt nur, wenn neben undefined/null genau ein
 * Glied bleibt, und nur unterhalb einer Liste, weil T selbst sonst Empty enthielte.
 */
function findTypeParameterPath(tsType: TypeNode, typeParameterName: string): string[] | undefined {
	switch (tsType.kind) {
		case ts.SyntaxKind.ParenthesizedType:
			return findTypeParameterPath((tsType as ParenthesizedTypeNode).type, typeParameterName);
		case ts.SyntaxKind.TypeOperator: {
			const typeOperator = tsType as TypeOperatorNode;
			return typeOperator.operator === ts.SyntaxKind.ReadonlyKeyword
				? findTypeParameterPath(typeOperator.type, typeParameterName)
				: undefined;
		}
		case ts.SyntaxKind.ArrayType:
			return prependPath('ElementType', findTypeParameterPath((tsType as ArrayTypeNode).elementType, typeParameterName));
		case ts.SyntaxKind.UnionType: {
			const choices = (tsType as UnionTypeNode).types.filter(choice =>
				choice.kind !== ts.SyntaxKind.UndefinedKeyword
				&& !(choice.kind === ts.SyntaxKind.LiteralType && (choice as LiteralTypeNode).literal.kind === ts.SyntaxKind.NullKeyword));
			const [onlyChoice] = choices;
			const path = choices.length === 1
				? findTypeParameterPath(onlyChoice!, typeParameterName)
				: undefined;
			return path?.length
				? path
				: undefined;
		}
		case ts.SyntaxKind.TypeReference: {
			const typeReference = tsType as TypeReferenceNode;
			const typeName = typeReference.typeName;
			if (typeName.kind !== ts.SyntaxKind.Identifier) {
				return undefined;
			}
			const typeArguments = typeReference.typeArguments ?? [];
			if (!typeArguments.length) {
				return typeName.text === typeParameterName
					? []
					: undefined;
			}
			if ((typeName.text === 'Array' || typeName.text === 'ReadonlyArray')
				&& typeArguments.length === 1) {
				return prependPath('ElementType', findTypeParameterPath(typeArguments[0]!, typeParameterName));
			}
			if (typeName.text === 'Record'
				&& typeArguments.length === 2
				&& typeArguments[0]!.kind === ts.SyntaxKind.StringKeyword) {
				return prependPath('ElementType', findTypeParameterPath(typeArguments[1]!, typeParameterName));
			}
			return undefined;
		}
		case ts.SyntaxKind.TypeLiteral: {
			// nur die reine Index-Signatur { [key: string]: T }, wie in tsTypeLiteralToJulType
			const members = (tsType as TypeLiteralNode).members;
			const [member] = members;
			if (members.length !== 1
				|| member!.kind !== ts.SyntaxKind.IndexSignature) {
				return undefined;
			}
			const indexSignature = member as IndexSignatureDeclaration;
			return indexSignature.parameters[0]?.type?.kind === ts.SyntaxKind.StringKeyword
				? prependPath('ElementType', findTypeParameterPath(indexSignature.type, typeParameterName))
				: undefined;
		}
		default:
			return undefined;
	}
}

function prependPath(key: string, path: string[] | undefined): string[] | undefined {
	return path && [key, ...path];
}

//#endregion Generics

//#region Typannotation

/**
 * Das Leere ist in JUL undefined, ein JS-null erfüllt Empty nicht. Jedes null in einer
 * Typannotation wird gemeldet, einmal je Fundstelle (die Übersetzung selbst läuft je Annotation
 * mehrfach und taugt dafür nicht).
 */
function reportNullInType(tsType: Node, sourceFile: SourceFile, errors: CompilerError[]): void {
	if (tsType.kind === ts.SyntaxKind.LiteralType
		&& (tsType as LiteralTypeNode).literal.kind === ts.SyntaxKind.NullKeyword) {
		errors.push({
			code: ErrorCode.nullNotAllowedInTypeScriptType,
			message: "'null' is not allowed in a TypeScript type, use 'undefined'.",
			...getPositionFromTsNode(tsType, sourceFile),
		});
		return;
	}
	ts.forEachChild(tsType, child => reportNullInType(child, sourceFile, errors));
}

/**
 * Übersetzt eine TS-Typannotation rein syntaktisch in den JUL-Typausdruck, den man in JUL dafür
 * schreiben würde. Liefert undefined, wenn sich der Typ nicht übersetzen lässt - der Aufrufer
 * bleibt dann beim bisherigen Verhalten (Any). Eine unbekannte Typreferenz wird nie als
 * JUL-Referenz ausgegeben: ein Generic T oder ein Interface wäre in JUL nicht definiert.
 */
function tsTypeToJulType(
	tsType: TypeNode,
	sourceFile: SourceFile,
	errors: CompilerError[],
): ParseValueExpression | undefined {
	const position = getPositionFromTsNode(tsType, sourceFile);
	switch (tsType.kind) {
		case ts.SyntaxKind.BigIntKeyword:
			return createReference('Integer', position);
		case ts.SyntaxKind.NumberKeyword:
			return createReference('Float', position);
		case ts.SyntaxKind.StringKeyword:
			return createReference('Text', position);
		case ts.SyntaxKind.BooleanKeyword:
			return createReference('Boolean', position);
		case ts.SyntaxKind.AnyKeyword:
		case ts.SyntaxKind.UnknownKeyword:
			return createReference('Any', position);
		case ts.SyntaxKind.NullKeyword:
		case ts.SyntaxKind.UndefinedKeyword:
		case ts.SyntaxKind.VoidKeyword:
			return { type: 'empty', ...position };
		case ts.SyntaxKind.ParenthesizedType:
			return tsTypeToJulType((tsType as ParenthesizedTypeNode).type, sourceFile, errors);
		case ts.SyntaxKind.LiteralType:
			return tsLiteralTypeToJulType(tsType as LiteralTypeNode, position);
		case ts.SyntaxKind.ArrayType:
			return createCollection(
				'List',
				(tsType as ArrayTypeNode).elementType,
				position,
				sourceFile,
				errors);
		case ts.SyntaxKind.TypeOperator: {
			const typeOperator = tsType as TypeOperatorNode;
			// readonly ändert nichts am Wert, keyof/unique lassen sich nicht übersetzen
			return typeOperator.operator === ts.SyntaxKind.ReadonlyKeyword
				? tsTypeToJulType(typeOperator.type, sourceFile, errors)
				: undefined;
		}
		case ts.SyntaxKind.TypeReference:
			return tsTypeReferenceToJulType(tsType as TypeReferenceNode, position, sourceFile, errors);
		case ts.SyntaxKind.TypeLiteral:
			return tsTypeLiteralToJulType(tsType as TypeLiteralNode, position, sourceFile, errors);
		case ts.SyntaxKind.UnionType:
			return tsUnionToJulType((tsType as UnionTypeNode).types, false, position, sourceFile, errors);
		case ts.SyntaxKind.FunctionType:
			return tsFunctionTypeToJulType(tsType as FunctionTypeNode, position, sourceFile, errors);
		default:
			return undefined;
	}
}

/**
 * Für verschachtelte Stellen: dort ist Any genauer als gar nichts, z.B. Foo[] -> List(Any).
 */
function tsTypeToJulTypeOrAny(
	tsType: TypeNode,
	sourceFile: SourceFile,
	errors: CompilerError[],
): ParseValueExpression {
	return tsTypeToJulType(tsType, sourceFile, errors)
		?? createReference('Any', getPositionFromTsNode(tsType, sourceFile));
}

function tsLiteralTypeToJulType(
	literalType: LiteralTypeNode,
	position: Positioned,
): ParseValueExpression | undefined {
	const literal = literalType.literal;
	switch (literal.kind) {
		case ts.SyntaxKind.StringLiteral:
			return {
				type: 'text',
				values: [{
					type: 'textToken',
					value: literal.text,
				}],
				...position,
			};
		case ts.SyntaxKind.NumericLiteral:
			return {
				type: 'float',
				value: +literal.text,
				...position,
			};
		case ts.SyntaxKind.BigIntLiteral:
			return {
				type: 'integer',
				// text endet auf n
				value: BigInt(literal.text.slice(0, -1)),
				...position,
			};
		case ts.SyntaxKind.TrueKeyword:
			return createReference('true', position);
		case ts.SyntaxKind.FalseKeyword:
			return createReference('false', position);
		case ts.SyntaxKind.NullKeyword:
			return { type: 'empty', ...position };
		default:
			return undefined;
	}
}

function tsTypeReferenceToJulType(
	typeReference: TypeReferenceNode,
	position: Positioned,
	sourceFile: SourceFile,
	errors: CompilerError[],
): ParseValueExpression | undefined {
	const typeName = typeReference.typeName;
	if (typeName.kind !== ts.SyntaxKind.Identifier) {
		return undefined;
	}
	const typeArguments = typeReference.typeArguments ?? [];
	const typeParameterReplacement = typeArguments.length
		? undefined
		: activeTypeParameters?.get(typeName.text);
	if (typeParameterReplacement) {
		return typeParameterReplacement(position);
	}
	switch (typeName.text) {
		case 'Array':
		case 'ReadonlyArray': {
			const [elementType] = typeArguments;
			return typeArguments.length === 1
				? createCollection('List', elementType!, position, sourceFile, errors)
				: undefined;
		}
		case 'Record': {
			const [keyType, valueType] = typeArguments;
			return typeArguments.length === 2
				&& keyType!.kind === ts.SyntaxKind.StringKeyword
				? createCollection('Dictionary', valueType!, position, sourceFile, errors)
				: undefined;
		}
		case 'CanonicalInteger':
			// Integer in kanonischer Laufzeitdarstellung, ohne Umwandlung an der Grenze (siehe core-lib.jul)
			return typeArguments.length
				? undefined
				: createReference('CanonicalInteger', position);
		case 'Error':
			return typeArguments.length
				? undefined
				: createReference('Error', position);
		default:
			return typeArguments.length
				? undefined
				: tsTypeAliasToJulType(typeName.text, sourceFile, errors);
	}
}

/**
 * Aliase, die gerade übersetzt werden: schützt vor Endlosschleifen bei zyklischen Aliasen (type A = A[]).
 */
const aliasesInTranslation = new Set<string>();

/**
 * Ein nicht generischer type-Alias derselben Datei steht für den Typ auf seiner rechten Seite.
 * Aliase mit Typparametern, aus anderen Dateien und Interfaces bleiben unübersetzbar.
 */
function tsTypeAliasToJulType(
	aliasName: string,
	sourceFile: SourceFile,
	errors: CompilerError[],
): ParseValueExpression | undefined {
	if (aliasesInTranslation.has(aliasName)) {
		return undefined;
	}
	const alias = sourceFile.statements.find((statement): statement is TypeAliasDeclaration =>
		statement.kind === ts.SyntaxKind.TypeAliasDeclaration
		&& (statement as TypeAliasDeclaration).name.text === aliasName);
	if (!alias || alias.typeParameters?.length) {
		return undefined;
	}
	aliasesInTranslation.add(aliasName);
	try {
		// Der Alias kennt die Typparameter der verwendenden Funktion nicht.
		return withTypeParameters(undefined, () => tsTypeToJulType(alias.type, sourceFile, errors));
	}
	finally {
		aliasesInTranslation.delete(aliasName);
	}
}

/**
 * Entweder eine reine Index-Signatur ({ [key: string]: T }) oder reine Properties
 * ({ a: T; b?: U }) - gemischte und leere Typliterale lassen sich nicht übersetzen.
 */
function tsTypeLiteralToJulType(
	typeLiteral: TypeLiteralNode,
	position: Positioned,
	sourceFile: SourceFile,
	errors: CompilerError[],
): ParseValueExpression | undefined {
	const members = typeLiteral.members;
	const firstMember = members[0];
	if (!firstMember) {
		// {} heißt in TS "alles außer null/undefined", nicht "leeres Objekt"
		return undefined;
	}
	if (firstMember.kind === ts.SyntaxKind.IndexSignature) {
		const indexSignature = firstMember as IndexSignatureDeclaration;
		const keyType = indexSignature.parameters[0]?.type;
		if (members.length !== 1
			|| keyType?.kind !== ts.SyntaxKind.StringKeyword) {
			return undefined;
		}
		return createCollection('Dictionary', indexSignature.type, position, sourceFile, errors);
	}
	const fields: ParseSingleDictionaryTypeField[] = [];
	for (const member of members) {
		if (member.kind !== ts.SyntaxKind.PropertySignature) {
			return undefined;
		}
		const propertySignature = member as PropertySignature;
		const propertyName = propertySignature.name;
		if (propertyName.kind !== ts.SyntaxKind.Identifier
			&& propertyName.kind !== ts.SyntaxKind.StringLiteral) {
			return undefined;
		}
		const tsFieldType = propertySignature.type;
		const fieldType = tsFieldType && tsTypeToJulTypeOrAny(tsFieldType, sourceFile, errors);
		fields.push({
			type: 'singleDictionaryTypeField',
			name: {
				type: 'name',
				name: propertyName.text,
				...getPositionFromTsNode(propertyName, sourceFile),
			},
			typeGuard: fieldType && propertySignature.questionToken
				? orEmpty(fieldType, tsFieldType!, sourceFile, errors)
				: fieldType,
			...(propertySignature.questionToken ? { optional: true } : {}),
			...getPositionFromTsNode(member, sourceFile),
		});
	}
	const symbols = createSymbolTable();
	fillSymbolTableWithFields(symbols, errors, fields, false);
	const dictionaryType: ParseDictionaryTypeLiteral = {
		type: 'dictionaryType',
		fields: fields as NonEmptyArray<ParseSingleDictionaryTypeField>,
		symbols: symbols,
		...position,
	};
	return dictionaryType;
}

/**
 * Ein Glied, das sich nicht übersetzen lässt, macht den ganzen Union unübersetzbar: Or(X Any)
 * wäre ohnehin Any. Empty steht vorne und nur einmal, wie in der core-lib (Or([] X)).
 */
function tsUnionToJulType(
	tsTypes: readonly TypeNode[],
	includeEmpty: boolean,
	position: Positioned,
	sourceFile: SourceFile,
	errors: CompilerError[],
): ParseValueExpression | undefined {
	const choices: ParseValueExpression[] = [];
	let emptyChoice: ParseValueExpression | undefined = includeEmpty
		? { type: 'empty', ...position }
		: undefined;
	for (const tsType of tsTypes) {
		const choice = tsTypeToJulType(tsType, sourceFile, errors);
		if (!choice) {
			return undefined;
		}
		if (choice.type === 'empty') {
			emptyChoice ??= choice;
		}
		else {
			choices.push(choice);
		}
	}
	const allChoices = emptyChoice
		? [emptyChoice, ...choices]
		: choices;
	if (allChoices.length === 1) {
		return allChoices[0];
	}
	return createCall('Or', allChoices, position);
}

/**
 * Die Parameternamen gehören zum Typ wie bei jeder JUL-Funktion, auch wenn TS den Callback
 * positional aufruft - wie die core-lib bei map. Ein Parameter ohne Namen (Destructuring) oder ein
 * generischer Callback macht den Funktionstyp deshalb unübersetzbar.
 */
function tsFunctionTypeToJulType(
	functionType: FunctionTypeNode,
	position: Positioned,
	sourceFile: SourceFile,
	errors: CompilerError[],
): ParseValueExpression | undefined {
	if (functionType.typeParameters
		|| functionType.parameters.some(parameter => parameter.name.kind !== ts.SyntaxKind.Identifier)) {
		return undefined;
	}
	const tsReturnType = functionType.type;
	// void heißt am Callback "der Rückgabewert wird ignoriert", nicht "liefert nichts"
	const returnType = tsReturnType.kind === ts.SyntaxKind.VoidKeyword
		? createReference('Any', getPositionFromTsNode(tsReturnType, sourceFile))
		: tsTypeToJulTypeOrAny(tsReturnType, sourceFile, errors);
	return createParseFunctionTypeLiteral(
		tsParametersToJulParameters(functionType.parameters, position, sourceFile, errors),
		returnType,
		'unknown',
		position,
		errors);
}

/**
 * Für optionale Felder und Parameter: der Typ darf zusätzlich fehlen.
 */
function orEmpty(
	julType: ParseValueExpression,
	tsType: TypeNode,
	sourceFile: SourceFile,
	errors: CompilerError[],
): ParseValueExpression {
	const position = getPositionFromTsNode(tsType, sourceFile);
	if (julType.type === 'empty') {
		return julType;
	}
	if (tsType.kind === ts.SyntaxKind.UnionType) {
		return tsUnionToJulType((tsType as UnionTypeNode).types, true, position, sourceFile, errors) ?? julType;
	}
	return createCall('Or', [{ type: 'empty', ...position }, julType], position);
}

/**
 * Ohne Empty: In JUL gibt es keine leere Liste und kein leeres Dictionary, leer ist immer Empty.
 * Eine TS-Funktion, die leer liefern kann, muss daher undefined zurückgeben und das mit
 * | undefined annotieren.
 */
function createCollection(
	collectionName: 'List' | 'Dictionary',
	tsElementType: TypeNode,
	position: Positioned,
	sourceFile: SourceFile,
	errors: CompilerError[],
): ParseFunctionCall {
	const elementType = tsTypeToJulTypeOrAny(tsElementType, sourceFile, errors);
	return createCall(collectionName, [elementType], position);
}

function createCall(
	functionName: string,
	args: ParseValueExpression[],
	position: Positioned,
): ParseFunctionCall {
	return {
		type: 'functionCall',
		functionExpression: createReference(functionName, position),
		arguments: {
			type: 'list',
			values: args as NonEmptyArray<ParseValueExpression>,
			...position,
		},
		...position,
	};
}

function createReference(name: string, position: Positioned): ParseReference {
	return {
		type: 'reference',
		name: {
			type: 'name',
			name: name,
			...position,
		},
		...position,
	};
}

//#endregion Typannotation

function isTsBindingPattern(tsName: BindingName): boolean {
	return tsName.kind === ts.SyntaxKind.ObjectBindingPattern
		|| tsName.kind === ts.SyntaxKind.ArrayBindingPattern;
}

function tsNameToJulName(tsName: BindingName, sourceFile: SourceFile): Name | undefined {
	// TODO case BindingPattern
	let name: string;
	switch (tsName.kind) {
		case ts.SyntaxKind.Identifier:
			name = tsName.text;
			break;
		case ts.SyntaxKind.ObjectBindingPattern:
		case ts.SyntaxKind.ArrayBindingPattern:
			const position = getPositionFromTsNode(tsName, sourceFile);
			console.error(`ts.SyntaxKind for Name not implemented yet: ${ts.SyntaxKind[tsName.kind]} in ${sourceFile.fileName}:${position.startRowIndex + 1}:${position.startColumnIndex + 1}`);
			return undefined;
		default:
			const assertNever: never = tsName;
			throw new Error(`Unexpected ts.SyntaxKind for Name: ${ts.SyntaxKind[(assertNever as BindingName).kind]}`);
	}
	return {
		type: 'name',
		name: name,
		...getPositionFromTsNode(tsName, sourceFile),
	};
}

export function getPositionFromTsNode(tsNode: Node, sourceFile: SourceFile): Positioned {
	const start = sourceFile.getLineAndCharacterOfPosition(tsNode.getStart(sourceFile));
	const end = sourceFile.getLineAndCharacterOfPosition(tsNode.getEnd());
	return {
		startRowIndex: start.line,
		startColumnIndex: start.character,
		endRowIndex: end.line,
		endColumnIndex: end.character,
	};
}