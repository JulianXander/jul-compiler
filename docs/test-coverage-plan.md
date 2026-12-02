# Plan: Coverage für `jul test`

Umgesetzt. Ziel: `jul test --coverage` meldet, welcher JUL-Code eines Projekts in keinem Test läuft,
vor allem welche Arme von `?`. Gemessen wird dynamisch, durch Zähler im erzeugten Code. Kein Gate,
Coverage ist nur Bericht.

## Entscheidungen

- **Einheit ist das Funktionsliteral.** Ein Zähler pro Funktionsliteral, gezählt wird jeder Aufruf.
  Branch-Arme sind Funktionsliterale, damit ist Branch-Coverage enthalten. Dazu gehört auch der
  flache Rest nach einem Branching (der Hauptweg nach einem Wächter), den der Parser als Arm baut.
  Eigene Zähler je Statement gibt es nicht: Ein JUL-Rumpf läuft ohne `return` mittendrin ganz durch,
  die Zeilenabdeckung wird aus den Funktionsliteralen abgeleitet.
- **Instrumentierung im Emitter, nicht über V8-Coverage.** Der Emitter bildet Arme oft nicht als
  eigene JS-Funktion ab (Dispatch über `getBranchDispatch`, if-Blöcke, Tail-Call-Schleifen, inline
  Listenschleifen). Die V8-Daten müssten über diese Formen auf JUL zurückgerechnet werden. Ein Zähler
  am Rumpf zählt dagegen in jeder Form dieselbe JUL-Einheit.
- **Die Basis der Quote sind die instrumentierten Funktionsliterale.** Arme, die der Dispatch
  weglässt, emittiert der Emitter nicht und zählen nicht mit. Der Checker meldet sie schon als
  unerreichbar (JUL5152).
- **Gemessen wird das ganze Projekt**: alle `.jul`-Dateien unterhalb der `jul-config.yaml`, ohne
  `*.test.jul`, ohne Ausgabeordner und ohne `node_modules`. Dateien, die kein Test importiert, werden
  mit `--coverage` zusätzlich geladen und emittiert, aber nicht ausgeführt, und gehen mit 0 in die
  Quote ein. Geladen werden sie erst nach der Fehlerausgabe, ihre Fehler erscheinen also nicht.
  Eingebundene `.ts`/`.js`/`.json`/`.yaml` zählen nicht. Kosten an yugioh: `jul test` 5,4 s, mit
  `--coverage` 5,9 s.
- **Konsole: nur die Gesamtzahl**, als Teil der Schlusszeile:
  `tests passed - 120 tests, coverage 87 % (412/473 functions)`. Abgerundet, 100 % steht nur da,
  wenn alles lief.
- **VSCode nativ** über das Coverage-API des Test Explorers. Kein lcov, kein HTML-Bericht.
- Ohne `--coverage` emittiert der Emitter nichts davon, Build und `jul test` bleiben unverändert.

## Umsetzung

### Emitter

- `EmitOptions.coverage`. Wie die Source-Map-Marker nur beim Emittieren einer ganzen Datei,
  `functionLiteralToEvaluableJs` (constant folding) zählt nie.
- `coverageCounterJs` liefert `_coverageCounts[<Knoten-Id>]++;` als erste Anweisung im Rumpf, in
  allen Formen: Arrow (`functionLiteralToJsParts`), if-Blöcke (`branchingStatementsToJs`, auch auf
  dem Weg zu einem Tail-Call), `?:`-Kette und `_branch` (über `functionLiteralToJsParts`), inline
  Listenschleifen (`inlinedListCallToJs`, je Durchlauf). Bei einer Tail-Call-Schleife steht der
  Zähler der Funktion vor dem `while`, er zählt Aufrufe, nicht Durchläufe.
- Am Dateianfang `const _coverageCounts = _coverageCounters(<Pfad>, <größte Id + 1>);` aus der
  Test-Runtime, auch ohne Literale: Dass das Array angelegt wurde, zeigt, dass die Datei geladen
  wurde.
- `syntaxTreeToJsWithMappings` und `emitToJs` liefern die Ids der instrumentierten Literale.
- Tests „Emitter Coverage“: mit Zählern, die wieder entfernt werden, ist das JS identisch zu dem
  ohne Option, je Form.

### Compiler

- CLI `jul test --coverage`, die CLI kennt dafür Optionen ohne Wert.
- `testProject` lädt die übrigen Dateien, emittiert die gemessenen mit Zählern und liest nach
  `_runTests` die Zähler (`_takeCoverageCounters`).
- `compiler/coverage.ts`, ohne IO: `getFileCoverage` (Funktionen, Branchings, Zeilen) und
  `getCoverageTotals`. Eine Zeile zählt wie das innerste Funktionsliteral, in dessen Rumpf sie liegt,
  auf oberster Ebene wie das Laden der Datei. Die erste Zeile eines Literals gehört zur umgebenden
  Anweisung (`f = (x) =>` ist die Definition), außer bei einem Arm, der in einer eigenen Zeile steht.
  Kommentar- und Leerzeilen im Rumpf sind kein Code.
- Report: Ereignis `coverage` vor `finished`, Pfade absolut, Positionen 1-basiert wie die übrigen
  Ereignisse (`ReportFileCoverage`).
- Tests in `coverage.test.ts`: Code wird emittiert und über `new Function` ausgeführt, die Zähler
  kommen aus der Test-Runtime.

### VSCode-Extension

- Drittes Run-Profil „Coverage“ (`TestRunProfileKind.Coverage`), Aufruf mit `--coverage`.
- Je Datei `FileCoverage.fromDetails`: `StatementCoverage` je Zeile, `BranchCoverage` je Arm an der
  Zeile, in der das Branching beginnt, `DeclarationCoverage` je benannter Funktion.
- Ruft ein Lauf `jul test` mehrmals auf (ganze Dateien und einzelne Tests, mehrere Projekte),
  addieren sich die Zahlen je Datei.

## Offen

- **Teillauf** (`--file`, `--name`): Die Quote bezieht sich weiter auf das ganze Projekt und sinkt
  entsprechend, die Schlusszeile kennzeichnet das nicht.
- **Funktionsliterale in Typposition** (Prädikat als Typ, siehe `needsRuntimeParams` im Emitter)
  zählen mit. Ob das im Bericht stört, zeigt die Nutzung.
- Die Extension ist nur gebaut und typgeprüft, nicht in VSCode von Hand ausprobiert.

## Nicht in diesem Plan

- Statische Erreichbarkeit im Language Server (Funktionen, die kein Test über Referenzen erreicht,
  live ohne Testlauf). Steht als Idee in `jul-compiler/TODO`.
- Gate mit Mindestquote, lcov, HTML-Bericht, Coverage im Playground.
