import { expect } from 'chai';
import { checkTypes } from '../checker/checker.js';
import { errorInfos } from '../compiler-errors.js';
import { parseCode } from '../parser/parser.js';
import * as runtime from '../runtime/runtime.js';
import { _coverageCounters, _takeCoverageCounters } from '../runtime/test-runtime.js';
import { ParsedFile } from '../syntax-tree.js';
import { FileCoverage, getCoverageTotals, getFileCoverage } from './coverage.js';
import { syntaxTreeToJsWithMappings } from './emitter.js';

interface CoverageRun {
	parsed: ParsedFile;
	coverageIds: number[];
	counters: Float64Array | undefined;
}

/**
 * Emittiert mit Zählern und führt das Modul aus, wie jul test --coverage, aber über new Function
 * statt als Modul.
 */
function runWithCoverage(code: string): CoverageRun {
	const parsed = parseCode(code, 'dummy.jul');
	checkTypes(parsed, {});
	const errors = parsed.checked!.errors.filter(error => errorInfos[error.code].severity === 'error');
	expect(errors.map(error => error.message)).to.deep.equal([]);
	const { js, coverageIds } = syntaxTreeToJsWithMappings(parsed.checkResult!, parsed.checked!.expressions!, '', 'dummy.jul', '', { coverage: true });
	const body = js
		.replace(/^(import \{[^}]*\} from '[^']*';\n)*/, '')
		.replaceAll(/^export const /gm, 'const ')
		.replace(/^export default /m, '');
	const runtimeNames = Object.keys(runtime);
	_takeCoverageCounters();
	new Function(...runtimeNames, '_coverageCounters', body)(
		...runtimeNames.map(name => (runtime as { [name: string]: unknown; })[name]),
		_coverageCounters);
	return { parsed, coverageIds, counters: _takeCoverageCounters().get('dummy.jul') };
}

function coverageOf(code: string): FileCoverage {
	const { parsed, coverageIds, counters } = runWithCoverage(code);
	return getFileCoverage(parsed, new Set(coverageIds), counters);
}

/**
 * Je Zeile (0-basiert) die Zahl, Zeilen ohne Code fehlen.
 */
function lineCountsOf(coverage: FileCoverage): { [rowIndex: number]: number; } {
	return Object.fromEntries(coverage.lines.map(line => [line.rowIndex, line.count]));
}

describe('Coverage', () => {
	it('eine nie aufgerufene Funktion zählt 0', () => {
		const coverage = coverageOf('f = (x: Integer) => x');
		expect(coverage.functions.map(({ name, count }) => ({ name, count }))).to.deep.equal([{ name: 'f', count: 0 }]);
	});
	it('jeder Aufruf zählt', () => {
		const coverage = coverageOf('f = (x: Integer) => x\na = f(1)\nb = f(2)');
		expect(coverage.functions[0]!.count).to.equal(2);
	});
	it('ein anonymes Funktionsliteral hat keinen Namen', () => {
		const coverage = coverageOf('values = [1 2 3]\nresult = values.map((value) => add(value 10))');
		expect(coverage.functions.map(({ name, count }) => ({ name, count }))).to.deep.equal([{ name: undefined, count: 3 }]);
	});
	it('die Arme eines Branchings zählen einzeln', () => {
		const coverage = coverageOf([
			'f = (x: Integer) =>',
			'\t?(x)',
			'\t\t[0] => §null§',
			'\t§sonst§',
			'a = f(1)',
		].join('\n'));
		expect(coverage.branchings).to.have.length(1);
		expect(coverage.branchings[0]!.arms.map(arm => coverage.functions[arm]!.count)).to.deep.equal([0, 1]);
	});
	it('ein unerreichbarer Arm fehlt im Branching', () => {
		const coverage = coverageOf([
			'f = (x: Integer) =>',
			'\t?(x)',
			'\t\t[1] => 1',
			'\t\t(t: Text) => 2',
			'\t3',
			'a = f(1)',
		].join('\n'));
		expect(coverage.branchings[0]!.arms.map(arm => coverage.functions[arm]!.count)).to.deep.equal([1, 0]);
	});
	it('der Rumpf eines unerreichbaren Arms ist kein Code', () => {
		const coverage = coverageOf([
			'f = (x: Integer) =>',
			'\t?(x)',
			'\t\t[1] => 1',
			'\t\t(t: Text) =>',
			'\t\t\t2',
			'\t3',
			'a = f(1)',
		].join('\n'));
		expect(lineCountsOf(coverage)).to.not.have.property('4');
	});
	it('ein Tail-Call zählt Aufrufe, seine Arme jeden Durchlauf', () => {
		const coverage = coverageOf([
			'f = (n: Integer sum: Integer) =>',
			'\t?(n)',
			'\t\t[0] => sum',
			'\tf(subtract(n 1) add(sum n))',
			'result = f(3 0)',
		].join('\n'));
		expect(coverage.functions.map(coveredFunction => coveredFunction.count)).to.deep.equal([1, 1, 3]);
	});
	it('Rumpfzeilen zählen wie ihre Funktion, die erste Zeile wie die Definition', () => {
		const coverage = coverageOf([
			'f = (x: Integer) =>',
			'\ty = add(x 1)',
			'\ty',
			'g = (x: Integer) =>',
			'\ty = add(x 2)',
			'\ty',
			'a = f(1)',
		].join('\n'));
		expect(lineCountsOf(coverage)).to.deep.equal({ 0: 1, 1: 1, 2: 1, 3: 1, 4: 0, 5: 0, 6: 1 });
	});
	it('das innerste Funktionsliteral bestimmt die Zeile', () => {
		const coverage = coverageOf([
			'f = (x: Integer) =>',
			'\tg = (y: Integer) =>',
			'\t\tadd(y 1)',
			'\tx',
			'a = f(1)',
		].join('\n'));
		expect(lineCountsOf(coverage)).to.deep.equal({ 0: 1, 1: 1, 2: 0, 3: 1, 4: 1 });
	});
	it('die Zeile eines Arms zählt wie der Arm', () => {
		const coverage = coverageOf([
			'f = (x: Integer) =>',
			'\t?(x)',
			'\t\t[0] => §null§',
			'\t\t[1] =>',
			'\t\t\t§eins§',
			'\t§sonst§',
			'a = f(1)',
		].join('\n'));
		expect(lineCountsOf(coverage)).to.deep.equal({ 0: 1, 1: 1, 2: 0, 3: 1, 4: 1, 5: 0, 6: 1 });
	});
	it('Kommentarzeilen im Rumpf sind kein Code', () => {
		const coverage = coverageOf([
			'f = (x: Integer) =>',
			'\t# Kommentar',
			'\tx',
		].join('\n'));
		expect(lineCountsOf(coverage)).to.deep.equal({ 0: 1, 2: 0 });
	});
	it('eine nie geladene Datei zählt überall 0', () => {
		const { parsed, coverageIds } = runWithCoverage('f = (x: Integer) => x\na = f(1)');
		const coverage = getFileCoverage(parsed, new Set(coverageIds), undefined);
		expect(lineCountsOf(coverage)).to.deep.equal({ 0: 0, 1: 0 });
		expect(coverage.functions[0]!.count).to.equal(0);
	});
	it('die Summe zählt gelaufene und alle Funktionsliterale über die Dateien', () => {
		const first = coverageOf('f = (x: Integer) => x\na = f(1)');
		const second = coverageOf('g = (x: Integer) => x');
		expect(getCoverageTotals([first, second])).to.deep.equal({ coveredCount: 1, functionCount: 2 });
	});
});
