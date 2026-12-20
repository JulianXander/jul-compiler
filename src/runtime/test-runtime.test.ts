import { expect } from 'chai';
import { resolve } from 'path';
import { pathToFileURL } from 'url';
import { _assertCall, _assertFailed, _checkAssumeTest, _takeAssertCall, deepEqual, equal } from './runtime.js';
import { _catchLoadFailure, _getLoadFailure, _runTests, test, TestLocation, TestResult } from './test-runtime.js';
import { reportAtCaller } from '../test-util.js';

/**
 * Registriert über register und prüft die gemeldeten Ergebnisse von _runTests samt Zählung.
 * Für jedes Ergebnis steht die Fehlschlagsmeldung, bei einem bestandenen Test undefined.
 */
const expectTestRun = reportAtCaller((
	register: () => void,
	failures: (string | undefined)[],
	failedCount: number,
) => {
	register();
	const results: TestResult[] = [];
	const counts = _runTests(result => results.push(result));
	expect(results.map(result => result.failure)).to.deep.equal(failures);
	expect(counts).to.deep.equal({ testCount: failures.length, failedCount: failedCount, skippedCount: 0 });
});

/**
 * Registriert über register, führt nur die Tests mit einem der filterNames aus und prüft die Namen
 * der gemeldeten Ergebnisse samt Zahl der übersprungenen.
 */
const expectFilteredRun = reportAtCaller((
	register: () => void,
	filterNames: string[],
	names: string[],
	skippedCount: number,
) => {
	register();
	const results: TestResult[] = [];
	const counts = _runTests(result => results.push(result), filterNames);
	expect(results.map(result => result.name)).to.deep.equal(names);
	expect(counts).to.deep.equal({ testCount: names.length, failedCount: 0, skippedCount: skippedCount });
});

/**
 * Registriert über register und prüft die Stelle der Exception des einzigen Tests.
 */
const expectFailureLocation = reportAtCaller((
	register: () => void,
	failureLocation: TestLocation | undefined,
) => {
	register();
	const results: TestResult[] = [];
	_runTests(result => results.push(result));
	expect(results.map(result => result.failureLocation)).to.deep.equal([failureLocation]);
});

const location = { file: 'a.test.jul', row: 3, column: 1 };

describe('_runTests', () => {
	it('passes-without-violation', () => {
		expectTestRun(
			() => test('a', () => undefined, location),
			[undefined],
			0);
	});
	// Geprüft wird nur mit assert und assume, der Rückgabewert zählt nicht.
	it('ignores-return-value', () => {
		expectTestRun(
			() => test('a', () => false, location),
			[undefined],
			0);
	});
	it('reports-exception-and-continues', () => {
		expectTestRun(
			() => {
				test('a', () => { throw new Error('kaputt'); }, location);
				test('b', () => undefined, location);
			},
			['threw kaputt', undefined],
			1);
	});
	// Mit Source Maps steht die .jul-Stelle im Stack. Frames davor (Runtime) zählen nicht.
	// Die Stelle steht da wie im Stack, relativ zum Arbeitsverzeichnis macht sie erst die CLI.
	it('reports-jul-location-of-exception', () => {
		const error = new Error('kaputt');
		error.stack = [
			'Error: kaputt',
			`    at _callFunction (${pathToFileURL(resolve('out/runtime.js')).href}:10:5)`,
			`    at fibonacci (${pathToFileURL(resolve('src/fibonacci.jul')).href}:4:3)`,
			`    at test (${pathToFileURL(resolve('fibonacci.test.jul')).href}:2:1)`,
		].join('\n');
		expectFailureLocation(
			() => test('a', () => { throw error; }, location),
			{ file: pathToFileURL(resolve('src/fibonacci.jul')).href, row: 4, column: 3 });
	});
	it('reports-jul-location-of-exception-with-windows-path', () => {
		const error = new Error('kaputt');
		error.stack = `Error: kaputt\n    at fibonacci (${resolve('fibonacci.jul')}:4:3)`;
		expectFailureLocation(
			() => test('a', () => { throw error; }, location),
			{ file: resolve('fibonacci.jul'), row: 4, column: 3 });
	});
	// Die Stelle steht nicht mehr in der Meldung, die setzt erst die Ausgabe zusammen.
	it('keeps-failure-text-without-location', () => {
		const error = new Error('kaputt');
		error.stack = `Error: kaputt
    at fibonacci (${resolve('fibonacci.jul')}:4:3)`;
		expectTestRun(
			() => test('a', () => { throw error; }, location),
			['threw kaputt'],
			1);
	});
	// Eine .jul-Stelle in der Meldung selbst ist kein Frame.
	it('ignores-jul-location-in-message', () => {
		const error = new Error('a.jul:1:1');
		error.stack = 'Error: a.jul:1:1\n    at f (C:\\x\\runtime.js:1:1)';
		expectFailureLocation(
			() => test('a', () => { throw error; }, location),
			undefined);
	});
	it('reports-location-from-given-locator', () => {
		const error = new Error('kaputt');
		test('a', () => { throw error; }, location);
		const results: TestResult[] = [];
		_runTests(
			result => results.push(result),
			undefined,
			thrown => thrown === error ? { file: 'b.jul', row: 2, column: 5 } : undefined);
		expect(results.map(result => result.failureLocation)).to.deep.equal([{ file: 'b.jul', row: 2, column: 5 }]);
	});
	it('reports-name-and-location', () => {
		test('a', () => { throw new Error('kaputt'); }, location);
		const results: TestResult[] = [];
		_runTests(result => results.push(result));
		expect(results.map(({ durationMs, ...result }) => result)).to.deep.equal([{ name: 'a', location: location, failure: 'threw kaputt' }]);
	});
	it('reports-duration', () => {
		test('a', () => undefined, location);
		const results: TestResult[] = [];
		_runTests(result => results.push(result));
		expect(results[0]!.durationMs).to.be.a('number').and.at.least(0);
	});
	// Das Register wird geleert, ein zweiter Lauf wiederholt nichts.
	it('runs-each-test-once', () => {
		test('a', () => undefined, location);
		_runTests(() => { });
		expectTestRun(() => { }, [], 0);
	});
	it('runs-only-tests-with-name', () => {
		expectFilteredRun(
			() => {
				test('a', () => undefined, location);
				test('b', () => undefined, location);
			},
			['b'],
			['b'],
			1);
	});
	it('runs-tests-with-any-of-the-names', () => {
		expectFilteredRun(
			() => {
				test('a', () => undefined, location);
				test('b', () => undefined, location);
				test('c', () => undefined, location);
			},
			['a', 'c'],
			['a', 'c'],
			1);
	});
	// In verschiedenen Dateien dürfen Namen gleich sein, ausgeführt werden dann alle gleichnamigen.
	it('runs-all-tests-with-same-name', () => {
		expectFilteredRun(
			() => {
				test('a', () => undefined, location);
				test('b', () => undefined, location);
				test('a', () => undefined, location);
			},
			['a'],
			['a', 'a'],
			1);
	});
	// Kein Teilstring-Treffer: 'a' wählt 'ab' nicht aus.
	it('matches-name-exactly', () => {
		expectFilteredRun(
			() => test('ab', () => undefined, location),
			['a'],
			[],
			1);
	});
	// Das Register wird auch ohne Treffer geleert.
	it('clears-skipped-tests', () => {
		test('a', () => undefined, location);
		_runTests(() => { }, ['b']);
		expectTestRun(() => { }, [], 0);
	});
});

describe('_runTests mit assume', () => {
	const violatingCall = () => _checkAssumeTest(undefined, value => value !== undefined, 'b.jul', 7, 2, 'GameCard');
	it('meldet einen Bruch mit Wert und behauptetem Typ', () => {
		expectTestRun(
			() => test('a', () => { violatingCall(); }, location),
			['assume violated: [] is not GameCard'],
			1);
	});
	it('meldet die Stelle des assume', () => {
		expectFailureLocation(
			() => test('a', () => { violatingCall(); }, location),
			{ file: 'b.jul', row: 7, column: 2 });
	});
	// JS-Code kann die Exception abfangen, der Test läuft dann durch.
	it('ein abgefangener Bruch lässt den Test trotzdem fehlschlagen', () => {
		expectTestRun(
			() => test('a', () => {
				try {
					violatingCall();
				}
				catch {
				}
			}, location),
			['assume violated: [] is not GameCard'],
			1);
	});
	it('der nächste Test startet ohne den Bruch', () => {
		expectTestRun(
			() => {
				test('a', () => { violatingCall(); }, location);
				test('b', () => undefined, location);
			},
			['assume violated: [] is not GameCard', undefined],
			1);
	});
	// Ein Bruch beim Laden der Module gehört zu keinem Test.
	it('ein Bruch vor dem Lauf zählt nicht für den ersten Test', () => {
		expect(violatingCall).to.throw();
		expectTestRun(
			() => test('a', () => undefined, location),
			[undefined],
			0);
	});
	it('kürzt einen langen Wert', () => {
		const value = { text: 'x'.repeat(300) };
		expectTestRun(
			() => test('a', () => { _checkAssumeTest(value, () => false, 'b.jul', 1, 1, 'Integer'); }, location),
			[`assume violated: [text = §${'x'.repeat(191)}… is not Integer`],
			1);
	});
});

describe('_runTests mit assert', () => {
	const failingCall = () => _assertCall('equal', equal, [1n, 2n])
		|| _assertFailed(_takeAssertCall(), 'Werte gleich', 'b.jul', 4, 2);
	it('meldet die Meldung und den ausgewerteten Aufruf', () => {
		expectTestRun(
			() => test('a', () => { failingCall(); }, location),
			['assert failed: Werte gleich: equal(1 2) returned false'],
			1);
	});
	it('ohne Aufruf als Bedingung nur die Meldung', () => {
		expectTestRun(
			() => test('a', () => _assertFailed(undefined, 'kaputt', 'b.jul', 4, 2), location),
			['assert failed: kaputt'],
			1);
	});
	it('meldet die Stelle des assert', () => {
		expectFailureLocation(
			() => test('a', () => { failingCall(); }, location),
			{ file: 'b.jul', row: 4, column: 2 });
	});
	it('ein abgefangener Bruch lässt den Test trotzdem fehlschlagen', () => {
		expectTestRun(
			() => test('a', () => {
				try {
					failingCall();
				}
				catch {
				}
			}, location),
			['assert failed: Werte gleich: equal(1 2) returned false'],
			1);
	});
	it('kürzt lange Argumente', () => {
		const value = { text: 'x'.repeat(300) };
		expectTestRun(
			() => test('a', () => { _assertCall('equal', equal, [value, 1n]) || _assertFailed(_takeAssertCall(), 'm', 'b.jul', 1, 1); }, location),
			[`assert failed: m: equal([text = §${'x'.repeat(191)}… 1) returned false`],
			1);
	});
	// Kleine Integer sind zur Laufzeit number, wie Floats.
	it('zeigt eine ganzzahlige number als Integer', () => {
		expectTestRun(
			() => test('a', () => { _assertCall('equal', equal, [4, 5]) || _assertFailed(_takeAssertCall(), 'm', 'b.jul', 1, 1); }, location),
			['assert failed: m: equal(4 5) returned false'],
			1);
	});
	it('zeigt eine gebrochene number als Float', () => {
		expectTestRun(
			() => test('a', () => { _assertCall('equal', equal, [1.5, 2]) || _assertFailed(_takeAssertCall(), 'm', 'b.jul', 1, 1); }, location),
			['assert failed: m: equal(1.5f 2) returned false'],
			1);
	});
	it('zeigt Kollektionen in JUL-Schreibweise', () => {
		expectTestRun(
			() => test('a', () => { _assertCall('deepEqual', deepEqual, [[1n, 'x'], { b: 2n }]) || _assertFailed(_takeAssertCall(), 'm', 'b.jul', 1, 1); }, location),
			['assert failed: m: deepEqual([1 §x§] [b = 2]) returned false'],
			1);
	});
});

describe('_getLoadFailure', () => {
	it('meldet ein verletztes assume beim Laden mit seiner Stelle', () => {
		let error: unknown;
		try {
			_checkAssumeTest(undefined, value => value !== undefined, 'b.jul', 7, 2, 'GameCard');
		}
		catch (thrown) {
			error = thrown;
		}
		expect(_getLoadFailure(_catchLoadFailure(error))).to.deep.equal({
			failure: 'assume violated: [] is not GameCard',
			failureLocation: { file: 'b.jul', row: 7, column: 2 },
		});
	});
	it('meldet eine andere Exception wie ein Test', () => {
		expect(_getLoadFailure(_catchLoadFailure(new Error('kaputt')))).to.deep.equal({ failure: 'threw kaputt' });
	});
	it('nimmt die Stelle einer Exception vom übergebenen Locator', () => {
		expect(_getLoadFailure(_catchLoadFailure(new Error('kaputt')), () => ({ file: 'b.jul', row: 2, column: 5 }))).to.deep.equal({
			failure: 'threw kaputt',
			failureLocation: { file: 'b.jul', row: 2, column: 5 },
		});
	});
});
