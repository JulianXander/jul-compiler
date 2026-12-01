# Plan: Coverage für `jul test`

Ziel: `jul test --coverage` meldet, welcher JUL-Code eines Projekts in keinem Test läuft, vor allem
welche Arme von `?`. Gemessen wird dynamisch, durch Zähler im erzeugten Code. Kein Gate, Coverage ist
nur Bericht.

## Entscheidungen

- **Einheit ist das Funktionsliteral.** Ein Zähler pro Funktionsliteral, gezählt wird bei jedem
  Aufruf. Branch-Arme sind Funktionsliterale, damit ist Branch-Coverage enthalten. Eigene Zähler je
  Statement gibt es nicht: Ein JUL-Rumpf läuft ohne `return` mittendrin ganz durch, die
  Zeilenabdeckung wird aus den Funktionsliteralen abgeleitet.
- **Instrumentierung im Emitter, nicht über V8-Coverage.** Der Emitter bildet Arme oft nicht als
  eigene JS-Funktion ab (Dispatch über `getBranchDispatch`, inline in `if`/`else`-Ketten bei
  Tail-Calls). Die V8-Daten müssten über diese Formen auf JUL zurückgerechnet werden. Ein Zähler am
  Rumpf des Funktionsliterals zählt dagegen in jeder Form dieselbe JUL-Einheit.
- **Die Basis der Quote sind die instrumentierten Funktionsliterale.** Arme, die der Dispatch
  weglässt, emittiert der Emitter nicht und zählen nicht mit. Der Checker meldet sie schon als
  unerreichbar (JUL5152).
- **Gemessen wird das ganze Projekt**: alle `.jul`-Dateien unterhalb der `jul-config.yaml`, ohne
  `*.test.jul`, ohne Ausgabeordner und ohne `node_modules`. Dateien, die kein Test importiert, werden
  mit `--coverage` zusätzlich geladen und emittiert, aber nicht ausgeführt, damit ihre
  Funktionsliterale mit 0 in die Quote eingehen. Ohne das fiele eine ungetestete Datei nicht auf.
  Eingebundene `.ts`/`.js`/`.json`/`.yaml` zählen nicht.
- **Konsole: nur die Gesamtzahl**, als Teil der Schlusszeile, etwa
  `tests passed - 120 tests, coverage 87 % (412/473 functions)`. Details zeigt VSCode.
- **VSCode nativ** über das Coverage-API des Test Explorers. Kein lcov, kein HTML-Bericht. lcov
  ließe sich später nachrüsten, falls eine CI oder ein externes Werkzeug es braucht.
- Ohne `--coverage` emittiert der Emitter nichts davon, Build und `jul test` bleiben unverändert.

## Schritte

### 1. Emitter: Zähler

- Neue `EmitOptions.coverage`. Wie bei den Source-Map-Markern gilt sie nur beim Emittieren einer
  ganzen Datei, `functionLiteralToEvaluableJs` (constant folding im Checker) bleibt ohne Zähler.
- Der Zähler steht als erstes Statement im Rumpf: `_coverage[<Knoten-Id>]++;`. Die Knoten-Id ist die
  Id, die der Parser je Datei vergibt (`setParentsAndIds`), eine eigene Zuordnungstabelle entfällt.
- Alle Formen laufen durch `functionLiteralToJsParts` bzw. `functionBodyToJs`:
  - normales Funktionsliteral (`case 'functionLiteral'`) und Arme von `_branch`,
  - Arme im Dispatch (`branchCallToJs`),
  - inline Arme bei Tail-Calls (`tailExpressionToJs`): Zähler im Block des Arms, zählt also je
    Iteration,
  - Tail-optimierte Funktion selbst: Zähler **vor** dem `while (true)`, zählt je Aufruf, nicht je
    Iteration.
- Der Zähler wird erst in das fertig erzeugte Rumpf-JS gesetzt, nachdem alle Entscheidungen des
  Emitters gefallen sind (Dispatch, Inlining, `isTrivialArgument`). Er darf keine davon kippen, das
  gehört als Kommentar an die Stelle.
- Am Dateianfang, nur mit der Option: `const _coverage = _coverageCounters(<Pfad der Quelldatei>,
  <Anzahl Knoten>);`. `_coverageCounters` liegt in `test-runtime.ts`, legt ein `Uint32Array` an und
  merkt es sich unter dem Pfad. Danach `npm run check-runtime-purity`.
- `syntaxTreeToJsWithMappings`/`emitToJs` geben zusätzlich die Ids der instrumentierten
  Funktionsliterale zurück, das ist die Basis der Quote.

Tests in `emitter.test.ts`, je ein `it`:
- Zähler in jeder der vier Formen oben, beim Tail-Call außerhalb der Schleife.
- Ohne Option kein Zähler und kein `_coverageCounters`.
- Mit Option, die Zähler wieder entfernt, ist das JS identisch zu dem ohne Option. Das sichert, dass
  der Zähler keine Entscheidung des Emitters ändert (an Dispatch, Tail-Call und `_branch`).
- Ein weggelassener Arm hat keinen Zähler und taucht nicht in der Rückgabe auf.
- `functionLiteralToEvaluableJs` ohne Zähler.
- Unvollständiger Baum (Abschnitt „Emitter mit Fehlern im Code“): kein Wurf, gültiges JS.

### 2. Compiler: Auswertung

- CLI: `jul test --coverage`.
- `testProject`: Mit `--coverage` zusätzlich die übrigen `.jul`-Dateien des Projekts laden und
  emittieren (siehe Entscheidungen). Nach `_runTests` die Zähler aus der Test-Runtime lesen.
- Neues Modul `compiler/coverage.ts`, rein und ohne IO: aus den Dokumenten, den instrumentierten Ids
  und den Zählern das Ergebnis berechnen:
  - je Datei die Funktionsliterale mit Bereich (Anfang und Ende aus dem Syntaxbaum), Zahl und, falls
    es ein Arm ist, dem zugehörigen Branching,
  - je Zeile eine Zahl: die des innersten instrumentierten Funktionsliterals, das die Zeile enthält.
    Zeilen auf oberster Ebene zählen, wenn die Datei geladen wurde.
  - die Gesamtquote (gelaufene / instrumentierte Funktionsliterale).
- `formatTestSummary` bekommt die Quote als weiteres Segment der Schlusszeile.
- Report (`--report`): ein Event `coverage` vor `finished` mit den Daten je Datei, absolute Pfade,
  Positionen 0-basiert wie die übrigen Events.

Tests in `coverage.test.ts`: Dokumente über `createInMemoryHost`, Zähler von Hand gesetzt, nicht
ausgeführt. Je ein `it` für Quote, verschachtelte Literale (innerstes gewinnt), Arme mehrerer Branches
in einer Zeile, Datei ohne Test (alles 0), `*.test.jul` nicht in der Basis.

### 3. VSCode-Extension

- In `test-explorer.ts` ein drittes Run-Profil mit `TestRunProfileKind.Coverage`, Aufruf von
  `jul test --coverage --report …`, sonst wie das Run-Profil.
- Das Event `coverage` wird zu `FileCoverage` je Datei (`run.addCoverage`), die Details lädt
  `loadDetailedCoverage`:
  - `StatementCoverage` je Zeile mit der abgeleiteten Zahl,
  - `BranchCoverage` je Arm, gehängt an die `StatementCoverage` des Branching-Ausdrucks,
  - `DeclarationCoverage` je benanntem Funktionsliteral (Name der Definition).
- Von Hand prüfen an einem Projekt aus `jul-examples` mit mehreren Armen in einer Zeile.

### 4. Doku und Abschluss

- `jul-homepage/docs/docs/tutorial/06-tests.md`: `--coverage` beschreiben, was gezählt wird, mit
  Beispiel. Hilfetext der CLI.
- Benches vor und nach Schritt 1 (`npm run bench`, `npm run bench-runtime`, beide mit `--save`).
  Ohne `--coverage` darf sich nichts bewegen.
- `jul-compiler/TODO`: Punkt „test coverage reporten“ entfernen.

## Offen, beim Umsetzen klären

- **Teillauf** (`--file`, `--name`): Die Quote bleibt auf das ganze Projekt bezogen und sinkt
  entsprechend. Prüfen, ob die Schlusszeile das kennzeichnen soll (`partial`).
- **Funktionsliterale in Typposition** (Prädikat als Typ, siehe `needsRuntimeParams` im Emitter):
  Sie werden als Funktion emittiert und zählen damit mit. Prüfen, ob das im Bericht sinnvoll
  aussieht oder sie herausgenommen werden.
- **Constant folding:** Prüfen, dass der Emitter keinen gefalteten Wert anstelle eines Aufrufs
  einsetzt. Sonst liefe eine getestete Funktion zur Laufzeit nicht und gälte als nicht abgedeckt.
- **Laden aller Dateien** in großen Projekten: Kosten an yugioh messen. Werden sie spürbar, die nicht
  importierten Dateien nur parsen und die Funktionsliterale aus dem Syntaxbaum zählen, statt zu
  emittieren. Dann muss diese Zählung aber dieselben Arme weglassen wie der Dispatch.

## Nicht in diesem Plan

- Statische Erreichbarkeit im Language Server (Funktionen, die kein Test über Referenzen erreicht,
  live ohne Testlauf). Steht als Idee in `jul-compiler/TODO`.
- Gate mit Mindestquote, lcov, HTML-Bericht, Coverage im Playground.
