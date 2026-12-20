import type typescript from 'typescript';
import { getTypeScript } from '../typescript-module.js';
type Node = typescript.Node;
type SourceFile = typescript.SourceFile;
type Statement = typescript.Statement;

/**
 * Das TypeScript-Paket, gesetzt beim Eintritt in shakeRuntime und removeModuleSyntax (siehe
 * typescript-module.ts): Der Bundler läuft auch im Browser.
 */
let ts: typeof typescript;

/**
 * runtime.js ohne die Definitionen, die von `usedNames` aus nicht erreichbar sind. `usedNames` sind
 * die Runtime-Namen, die die emittierten Dateien importieren (getUsedRuntimeNames).
 *
 * Voraussetzung: Die Runtime hat beim Laden keine Seiteneffekte, jede Anweisung auf oberster Ebene
 * ist eine Deklaration (scripts/check-runtime-purity.mjs). Nur dann ist es sicher, eine Deklaration
 * wegzulassen, die niemand erreicht.
 *
 * Erreichbarkeit geht nach Namen, nicht nach Bindungen: Ein lokaler Bezeichner, der wie eine
 * Definition der obersten Ebene heißt, hält diese am Leben. Das schätzt nur nach oben ab.
 *
 * Eine weggelassene Anweisung wird durch ihre Zeilenumbrüche ersetzt. Damit bleiben alle
 * Zeilennummern gleich, Stacktraces und Source Maps auf runtime.js stimmen weiter.
 */
export function shakeRuntime(runtimeJs: string, usedNames: Iterable<string>): string {
	ts = getTypeScript();
	const sourceFile = parseRuntime(runtimeJs);
	const statements = sourceFile.statements;
	const declaredNames = statements.map(statement => getDeclaredNames(statement, sourceFile));
	/** Anweisungen je deklariertem Namen, auch export { a as b } unter b. */
	const statementsByName = new Map<string, number[]>();
	declaredNames.forEach((names, index) => {
		names.forEach(name => {
			const indices = statementsByName.get(name) ?? [];
			indices.push(index);
			statementsByName.set(name, indices);
		});
	});
	const kept = new Set<number>();
	const pending: number[] = [];
	const keepName = (name: string) => {
		statementsByName.get(name)?.forEach(index => {
			if (!kept.has(index)) {
				kept.add(index);
				pending.push(index);
			}
		});
	};
	// Alles, was nichts deklariert, bleibt stehen. Nach der Voraussetzung sind das nur leere
	// Anweisungen, der Fall ist also nur Vorsicht.
	declaredNames.forEach((names, index) => {
		if (!names.length) {
			kept.add(index);
			pending.push(index);
		}
	});
	for (const name of usedNames) {
		keepName(name);
	}
	while (pending.length) {
		const index = pending.pop()!;
		collectReferencedNames(statements[index]!, sourceFile).forEach(keepName);
	}
	let result = '';
	let position = 0;
	statements.forEach((statement, index) => {
		if (kept.has(index)) {
			return;
		}
		const start = statement.getStart(sourceFile);
		const end = statement.getEnd();
		result += runtimeJs.slice(position, start) + runtimeJs.slice(start, end).replace(/[^\n]/g, '');
		position = end;
	});
	return result + runtimeJs.slice(position);
}

function getDeclaredNames(statement: Statement, sourceFile: SourceFile): string[] {
	if (ts.isVariableStatement(statement)) {
		return statement.declarationList.declarations.flatMap(declaration =>
			ts.isIdentifier(declaration.name) ? [declaration.name.text] : []);
	}
	if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
		return [statement.name.text];
	}
	if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
		return statement.exportClause.elements.map(element => element.name.getText(sourceFile));
	}
	return [];
}

/**
 * Alle Bezeichner im Teilbaum, außer Feld- und Methodennamen: `values.map(...)` darf `map` nicht
 * am Leben halten.
 */
function collectReferencedNames(statement: Statement, sourceFile: SourceFile): string[] {
	const names: string[] = [];
	const visit = (node: Node) => {
		if (ts.isIdentifier(node) && !isMemberName(node)) {
			names.push(node.text);
		}
		ts.forEachChild(node, visit);
	};
	visit(statement);
	// Bei export { a as b } ist a die Referenz, b der deklarierte Name.
	if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
		statement.exportClause.elements.forEach(element => names.push((element.propertyName ?? element.name).getText(sourceFile)));
	}
	return names;
}

function isMemberName(identifier: typescript.Identifier): boolean {
	const parent = identifier.parent;
	switch (parent.kind) {
		case ts.SyntaxKind.PropertyAccessExpression:
			return (parent as typescript.PropertyAccessExpression).name === identifier;
		case ts.SyntaxKind.PropertyAssignment:
		case ts.SyntaxKind.MethodDeclaration:
		case ts.SyntaxKind.PropertyDeclaration:
		case ts.SyntaxKind.GetAccessor:
		case ts.SyntaxKind.SetAccessor:
			return (parent as typescript.NamedDeclaration).name === identifier;
		case ts.SyntaxKind.ExportSpecifier:
			// Wird in collectReferencedNames gezielt behandelt.
			return true;
		default:
			return false;
	}
}

/**
 * runtime.js bzw. test-runtime.js ohne export und import, für das Bundle: Dort stehen beide vor den
 * Modulen im selben Scope. Ein export vor einer Deklaration wird zu Leerzeichen, ein umbenannter
 * Export (export { a as b }) zur Bindung const b = a, der Import der Runtime in test-runtime.js
 * entfällt. Wie bei shakeRuntime bleiben alle Zeilennummern gleich, die Source Map stimmt weiter.
 */
export function removeModuleSyntax(runtimeJs: string): string {
	ts = getTypeScript();
	const sourceFile = parseRuntime(runtimeJs);
	let result = '';
	let position = 0;
	sourceFile.statements.forEach(statement => {
		if (ts.isImportDeclaration(statement)) {
			if (!ts.isStringLiteral(statement.moduleSpecifier)
				|| statement.moduleSpecifier.text !== './runtime.js') {
				throw new Error(`Unexpected import in runtime: ${statement.getText(sourceFile)}`);
			}
			const start = statement.getStart(sourceFile);
			const end = statement.getEnd();
			result += runtimeJs.slice(position, start) + runtimeJs.slice(start, end).replace(/[^\n]/g, '');
			position = end;
			return;
		}
		if (ts.isExportDeclaration(statement)) {
			if (statement.moduleSpecifier
				|| !statement.exportClause
				|| !ts.isNamedExports(statement.exportClause)) {
				throw new Error(`Unexpected export in runtime: ${statement.getText(sourceFile)}`);
			}
			const start = statement.getStart(sourceFile);
			const end = statement.getEnd();
			const bindings = statement.exportClause.elements
				.filter(element => element.propertyName)
				.map(element => `const ${element.name.getText(sourceFile)} = ${element.propertyName!.getText(sourceFile)};`);
			const lineBreaks = runtimeJs.slice(start, end).replace(/[^\n]/g, '');
			result += runtimeJs.slice(position, start) + bindings.join(' ') + lineBreaks;
			position = end;
			return;
		}
		const exportKeyword = ts.canHaveModifiers(statement)
			? ts.getModifiers(statement)?.find(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)
			: undefined;
		if (!exportKeyword) {
			return;
		}
		const start = exportKeyword.getStart(sourceFile);
		const end = exportKeyword.getEnd();
		result += runtimeJs.slice(position, start) + ' '.repeat(end - start);
		position = end;
	});
	return result + runtimeJs.slice(position);
}

function parseRuntime(runtimeJs: string): SourceFile {
	return ts.createSourceFile('runtime.js', runtimeJs, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
}
