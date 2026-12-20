# Plan: Laufzeit-Performance des JS-Backends

Laufendes Vorhaben, Punkt für Punkt: Jeder Schritt wird erst gemessen und dann gebaut oder verworfen. Ziel:
möglichst schnelles JS aus unverändertem JUL-Code, ohne neue Syntax, gemessen an den KI-Simulationen in `C:\Projects\privat\yugioh`. Das erste Profil der Lookahead-KI steht in
[backlog/profil-yugioh-lookahead.md](../backlog/profil-yugioh-lookahead.md).

## Erledigt

| Schritt | Gewinn im yugioh-Match |
|---|---|
| Benannte Argumente als direkte Aufrufe, `params` nur wo die Laufzeit sie liest ([backlog/typed-emission.md](../backlog/typed-emission.md)) | −9,8 % |
| Branching-Diskriminatoren statt `_branch` mit vollem Typcheck (ebenda) | Fixtures um Faktor 500 bis 1000 |
| Listenfunktionen mit Funktionsliteral als Schleife an der Aufrufstelle (`inlinedListCallToJs`: `exists`, `filter`, `map`, `filterMap`, `all`, `findFirst`, `aggregate`) | −15,6 % |
| History aus der Spiellogik entfernt (in yugioh, ohne Compiler-Änderung, [backlog/inplace-mutationen.md](../backlog/inplace-mutationen.md)) | −5,6 % |
| `flatten` und `_combineObject` als Schleifen statt `flatMap`, `filter`, `concat` und `Object.assign` mit Spread | −10,7 % |
| Listenschleife als Rückgabewert einer Funktion als Anweisungen statt IIFE (`inlinedListStatementsToJs`, erster Teil von Punkt 1) | Suche −6,8 % |
| Listenschleife als Definition in einem Rumpf im benannten Block statt IIFE (`inlinedListDefinitionToJs`, zweiter Teil von Punkt 1) | Suche −6,0 % |
| Branch-Arme als Anweisungen statt IIFE auch als Wert einer Definition und als Ergebnis eines Listen-Callbacks (`branchingDefinitionToJs`, dritter Teil von Punkt 1) | Suche −8,5 %, `games` −11,1 % |
| Gemeinsamer Ausgang `Exit` für Rumpf, branching und Listenschleife, beliebig verschachtelt (vierter Teil von Punkt 1) | Suche −4,2 % |
| Vorziehen aus Ausdrücken: einfache Arme direkt in der ?:-Kette, Sammelpunkt je Anweisung, and/or und ?: als Anweisungen (letzter Teil von Punkt 1) | Suche −9,4 %, `games` −6,4 % |
| Stabile Objektformen: geschlossene Records, jedes Feld ohne `?` steht im Literal, nur `b?: X` darf fehlen (Migration mit `scripts/migrate-optional-fields.mjs`). Gewonnen hat die Migration selbst, weil `GameCard` und `GameState` immer alle Felder haben. Sortieren der Schlüssel und Ausschreiben der Spreads im Emitter brachten nichts (siehe „Gemessen, kein Gewinn“) | etwa −15 % (166 bis 175 s auf 144 bis 146 s) |
| Integer als `number` im sicheren Bereich, sonst `bigint` ([integer-darstellung.md](../integer-darstellung.md), 08.11.2026) | Partie Greedy gegen Greedy −16,9 % |

**`flatten` und `_combineObject`** (24.10.2026):
- **Fixture `list-concat`** (ms je 1 Mio. Aufrufe): `flattenShort` 192 auf 26, `concatLists` 54 auf 25, `mergeDictionaries` 67 auf 37. Beim Dictionary hilft vor allem, das erste Teil per Spread zu klonen statt per `Object.assign` in ein leeres Objekt.
- **yugioh-Match**, sechs abwechselnde Läufe mit identischem Compiler: Median 12 091 ms auf 10 801 ms. Jeder neue Lauf war schneller als jeder alte, das Spielergebnis blieb gleich.
- Das Tick-Profil hatte etwa 3 bis 4 % erwarten lassen. Unter Windows unterschätzt es Posten, die in V8-Builtins und C++ laufen.
- Die übrigen Listen-Builtins (`map`, `filter`, `some`, `every`, `findIndex`, `forEach`) inlinet TurboFan selbst, sie brauchen keinen Umbau.

**Listenschleife als Rückgabewert ohne IIFE** (12.12.2026, Anlass: Jul-Finding 100 in yugioh):
- **Was:** Ist ein inline erzeugter Listenaufruf der letzte Ausdruck eines Funktionsrumpfs (auch eines Branch-Arms als Anweisung), stehen seine Anweisungen direkt im Rumpf statt in `return (() => {…})()`. Jedes `return` darin verlässt dann die Funktion, das ist gleichbedeutend. Im yugioh-Such-Bundle 146 von 153 `return (() => {`-Stellen. Listenschleifen in einem Ausdruck oder an eine Variable gebunden bleiben IIFEs (Rest von Punkt 1).
- **Fixture `list-search`** (ms je 1 Mio. Aufrufe, alt und neu dreimal abwechselnd): `containsBoth` 18 auf 9,4, neue Fixture `hasAnyOf` (je Element einer langen Liste ein `elementExists`, das Muster aus Finding 100) 450 auf 186. `callbacks` und `object-shapes` unverändert. In den beiden mit `--save` protokollierten Zeilen lagen `callbacks/sumWith*` und `object-shapes` nachher 13 bis 20 % höher: Drift zwischen den Läufen, abwechselnd gemessen nicht vorhanden.
- **yugioh-Suche** (`ab-search.js --base-bundle`, Bundles mit altem und neuem Compiler auf demselben Stand): Suite −6,8 % (95 %: −8,6 bis −5,0, 12 Runden), Menge `games` −4,5 % (−6,4 bis −2,1). `inputs_hash` gleich, Tests und Fuzz (Seeds 1–50) grün. Ein Labor am fertigen Bundle (dieselbe Umformung per acorn) hatte −6,1 % gezeigt.
- Nebenbei: die Fixtures `branching`, `object-shapes` und `recursion` standen noch auf dem vorangestellten `?(x)` und brachen `bench-runtime` ab, auf `x ?` migriert.

**Listenschleife als Definition ohne IIFE** (12.12.2026):
- **Was:** `x = liste.f((value) => …)` in einem Rumpf (Funktion, Branch-Arm, Callback einer inline erzeugten Schleife) wird zu `let x; _listN: { … }`, jeder Ausstieg der Schleife zu `x = ergebnis; break _listN;` (die Vorlagen in `inlinedListFunctions` bekommen dafür eine Ausstiegsfunktion statt eines festen `return`). Der Block hält `_listValues` und die übrigen Hilfsnamen lokal. Die Labels zählen je Datei ab 0 und werden vorab vergeben, damit verschachtelte Definitionen in Callbacks eigene bekommen. Ausgenommen: oberste Ebene (exportiert), `_`, Namen mit `_list` am Anfang. Im yugioh-Such-Bundle alle 208 Stellen.
- **yugioh-Suche** (`ab-search.js --base-bundle`, Bundles vom vorigen und neuen Compiler auf demselben Stand): Suite −6,0 % (95 %: −8,9 bis −3,6, 12 Runden), Menge `games` −5,2 % (−6,6 bis −2,8). `inputs_hash` gleich, Tests und Fuzz (Seeds 1–50) grün. Vorher Labor am Bundle (acorn): −8,0 % (−12,8 bis −2,8).
- **Fixture `list-search/removeIfPresent`** (neu, Muster von `removeElements`): abwechselnd gemessen kein Unterschied (alt 152/153/185, neu 171/147/154 ms). Siehe Grenzen der Fixtures.
- **Fixture `board-update/removeCards`** (neu, `removeBoardCards` nachgebildet: zwei Boards, je fünf Zonen über dieselbe Hilfsfunktion mit `hasRemoved`-Definition): abwechselnd gemessen alt 272/272/274, neu 223/223/233 ms, etwa −18 %. In den mit `--save` protokollierten Zeilen („Nachtrag vorher/nachher“) 308 auf 222 ms, darin auch Drift zwischen den Läufen.

**Branch-Arme als Anweisungen in Definition und Listen-Callback** (20.12.2026):
- **Was:** `branchingStatementsToJs` gibt sein Ergebnis über einen Ausgang ab statt per `return` (damals `StatementExit`, seit dem nächsten Schritt `Exit`). Als Wert einer Definition in einem Rumpf (auch der letzten) wird daraus `let x; _branchingN: { if (…) { …; x = r; break _branchingN; } …; x = r; }`, als letzter Ausdruck des Callbacks einer inline erzeugten Listenschleife je Arm `step(r); continue;`. Am letzten Weg entfällt der Sprung. JUL-Namen beginnen mit einem Buchstaben, sie verdecken also keine Hilfsnamen.
- **Umfang im yugioh-Such-Bundle:** ?:-Ketten mit Branch-IIFE 494 → 83 (301 Definitionen, davon 11 als letzter Ausdruck, und 110 Callback-Ergebnisse). Übrig sind Ketten mitten in Ausdrücken (Record-Feld, Argument, Listenelement, Operand) und 2 Definitionen auf oberster Ebene.
- **yugioh-Suche** (`ab-search.js --base-bundle`, Bundles vom vorigen und neuen Compiler auf demselben Stand, 12 Runden): Suite −8,5 % (95 %: −10,0 bis −6,8), Menge `games` −11,1 % (−11,7 bis −10,6). `inputs_hash` gleich, Tests und Fuzz (Seeds 1–50) grün.
- **Fixtures:** unverändert. Ihre branchings stehen in Return-Position, siehe Grenzen der Fixtures.
- **Absicherung:** Die Differenzprüfung gegen `_branch` (`branch-dispatch-difference.test.ts`) läuft jetzt auch für die Definition und das Callback-Ergebnis, die Form „Ausdruck“ steht dafür als Argument eines Aufrufs.

**Gemeinsamer Ausgang für Rumpf, branching und Listenschleife** (20.12.2026):
- **Was:** Ein Typ `Exit` (`return`, `assign` mit `break label`, `step` mit `continue`) ersetzt `ExitJs`, `returnExitJs`, `StatementExit` und das feste `return` in `functionBodyToJs`. Jedes Konstrukt reicht ihn an seine inneren Wege weiter, `final` lässt den Sprung am Ende der Folge weg. Der Callback-Rumpf einer Listenschleife läuft jetzt über `functionBodyToJs` mit einem step-Ausgang, statt eigener Logik. Eine Listenschleife mit step-Ausgang (Ergebnis eines Callbacks oder eines Arms darin) schreibt ihr Ergebnis in eine Hilfsvariable `_listOutN` in einem benannten Block, der step folgt danach. So kreuzt kein `continue` ohne Label und kein Hilfsname (`_listResult` …) eine Schleifengrenze. Neu ohne IIFE: Listenschleife als Ergebnis eines Callbacks oder eines Arms darin, Definition als letzter Ausdruck eines Callbacks. Nebenbei stimmt die Einrückung der Schleifen in Rümpfen und Blöcken.
- **Umfang im yugioh-Such-Bundle:** IIFEs 438 → 393. Übrig: 175 Listenschleifen, 167 Branch-Arme und 51 Arrows um ein Branch-Argument, alle mitten in Ausdrücken (83 ?:-Ketten), dazu Definitionen auf oberster Ebene.
- **yugioh-Suche** (`ab-search.js --base-bundle` gegen das Bundle des vorigen Schritts, 12 Runden): Suite −4,2 % (95 %: −6,7 bis −1,7), Menge `games` −2,8 % (−6,8 bis +1,4, nicht nachweisbar). `inputs_hash` gleich, Tests und Fuzz (Seeds 1–50) grün.
- **Fixtures:** unverändert.

**Vorziehen aus Ausdrücken** (20.12.2026), in drei Stufen:
- **Stufe 1, einfache Arme:** Ein Arm aus einem einzigen Ausdruck ohne eigene Bindung (außer `_` oder dem Namen des Arguments selbst) steht direkt in der `?:`-Kette, ohne Arrow (`getExpressionArm`). Nicht im Coverage-Modus, und nur wenn der Ausdruck selbst nichts Vorzuziehendes enthält.
- **Stufe 2, Sammelpunkt je Anweisung:** `functionBodyToJs` gibt jeder Anweisung, die etwas Vorzuziehendes enthält (`statementNeedsHoisting`), einen `HoistContext`. Darin wird in A-Normalform emittiert: Jeder Aufruf und jedes branching, das nicht selbst die Anweisung ist, kommt in Emissionsreihenfolge in `const _tN = …` davor, eine Listenschleife in `let _listOutN; _listN: {…}`, ein branching mit Anweisungs-Armen in `let _branchingOutN; _branchingN: {…}` (beide mit `assign`-Ausgang), das Argument einer `?:`-Kette in `const _tN`. Emissionsreihenfolge ist Auswertungsreihenfolge, also bleibt die Reihenfolge der Seiteneffekte. Eine Variable oder ein Literal bleibt stehen.
- **Stufe 3, bedingte Positionen:** Der zweite Operand von `and`/`or` mit Vorzuziehendem wird zu `let _tN = a; if (_tN) { …; _tN = b; }` (bei `or` `!_tN`). Ein branching mit Vorzuziehendem in einem Arm wird als Ganzes zu if-Blöcken, das Vorgezogene steht dann im Block seines Arms. Was nicht vorgezogen wird (Funktionsliterale, `assert`, bedingte Teile ohne Vorzuziehendes), wird ohne Sammelpunkt emittiert.
- **Umfang im yugioh-Such-Bundle:** IIFEs 393 → 3, alle auf oberster Ebene des Bench-Einstiegs (dort gibt es keinen Sammelpunkt, Definitionen werden exportiert). Bundle 3553 → 3534 kB.
- **yugioh-Suche** (`ab-search.js --base-bundle` gegen das Bundle des vorigen Schritts, 12 Runden): Suite −9,4 % (95 %: −11,9 bis −7,3), Menge `games` −6,4 % (−7,7 bis −4,9). `inputs_hash` gleich, 697 Tests und Fuzz (Seeds 1–50) grün. `jul test` 5,1 → 4,9 s.
- **Tests:** `hoisting.test.ts` führt den Code aus und prüft die Reihenfolge per protokollierendem Aufruf und dass bedingte Teile nur bei Bedarf laufen. Die Differenzprüfung des Dispatch läuft in Ausdrucksposition jetzt über beide Wege (?:-Kette und vorgezogen).
- **Fixtures:** Compiler-Benches nach dem Schritt mit `--save` protokolliert. `bench-runtime` streute zwischen zwei Läufen auf demselben Stand bis 18 % (`attackRound`), die Ausschläge (auch bei `json`/`parsing`, die der Emitter nicht berührt) sind Drift.

**Gemessen, kein Gewinn:**
- `equal`, `not` und `getElement` direkt ausschreiben: V8 inlinet die Wrapper selbst.
- `add` mit Rest-Parametern und `reduce` gegen direktes `a + b`: im Mikrotest 25 gegen 14 ms je 2 Mio. Aufrufe, im Match bedeutungslos.
- Den Index nur bilden, wenn der Callback ihn nimmt (`fn.length`): langsamer, der Zugriff auf `length` kostet mehr als der BigInt.
- Records im Spread ausgeschriebenes Literal statt `{...s, turn}`: höchstens etwa 4 % am Match. Mit geschlossenen Record-Typen ist es semantisch zulässig, weil ein Wert keine weiteren Felder mit Wert haben darf, der Gewinn bleibt aber klein.
- Stufe 1 der In-place-Mutation (frische lokale Werte): nur 0,2 % der kopierten Felder.
- Schlüssel eines Record-Literals im Emitter alphabetisch sortieren: nach der Migration auf stabile Objektformen im Match gleich schnell (Median 145,8 gegen 145,6 s), wieder ausgebaut.

**Gemessen, langsamer:**
- Namen für anonyme Funktionen (`function f$filter1() {…}` statt Arrow): yugioh-Suche +2,7 %, verworfen. Begründung und Messung in [entscheidungen.md](../entscheidungen.md).

## Profil

Tick-Profil (`--prof`), aufgenommen am 24.10.2026 mit Node 24.19 auf yugioh `cb16121`. Gemessen wurde `node out-bench/bundle.js 1 lookahead greedy`. Unter Windows kamen nur etwa 1000 Ticks zustande, die Anteile passen aber zum früheren Profil mit 11,6 Mio. Ticks. Das Profil zeigt den Stand vor den stabilen Objektformen und vor Integer als `number`, die Posten Hidden Classes, Spread-Kopien und `StrictEqual` sind seitdem angegangen (siehe Erledigt).

| Anteil | Posten | Ursache |
|---|---|---|
| etwa 10,5 % | `LoadIC_Megamorphic`, `LoadICTrampoline_Megamorphic` | Objekte desselben Typs in vielen Hidden Classes, siehe unten |
| etwa 8 % | `CreateDataProperty`, `CloneObjectIC(_Slow)`, `DefineNamedOwnIC` | Spread-Kopien in Zustandsupdates. Den langsamen Pfad wählt V8 auch wegen der wechselnden Formen. |
| etwa 4,5 % | `ArrayPrototypeFlatMap`, `FlattenIntoArrayWithoutMapFn` | `flatten` in der Runtime, inzwischen behoben (siehe oben) |
| etwa 5,4 % | GC | |
| etwa 2,4 % | `StrictEqual` | `===` auf BigInt |
| etwa 2,1 % | `getSearchKey` | Schlüssel der Transpositionstabelle in der KI, Nutzercode |
| etwa 1,4 % | `FastNewClosure` | Branches als sofort aufgerufene Arrows, verbliebene Callbacks |

**Hidden Classes** (`--log-ic` sowie Zählung der Schlüsselfolgen am Eingang von `applyToGameState`):
- **GameState** hat 78 verschiedene Schlüsselfolgen, Zugriffsstellen auf `boards` und `turnPlayer` sehen je 87 Maps.
- **Karten** haben 23 Formen mit 5 bis 18 Feldern.
- **Ursache** ist nicht die Feldreihenfolge in den Literalen. Optionale Felder fehlen in manchen Objekten und kommen in anderen per Spread hinzu, in wechselnder Reihenfolge. Bei GameState betrifft das `resolvingEffectStepIndex`, `winner` und `chain`, bei Karten `face`, `battlePosition`, `def`, `level` und `effectsNegated`.
- **Am häufigsten megamorph** sind die Zugriffe auf `boards`, `priority`, `chain`, `turnPlayer`, `cards` und `pendingSummon`.

## Offen, nach erwartetem Gewinn geordnet

Je Punkt erst die Fixture in `scripts/bench-runtime` auf dem ungeänderten Compiler messen und mit
`--save` protokollieren, dann ändern. Der yugioh-Bench streut um etwa 10 % und bestätigt danach nur,
dass der Gewinn im echten Lauf ankommt. Gewinne unter etwa 5 % lassen sich dort nur mit mehreren
abwechselnden Läufen nachweisen.

1. **Branches ohne sofort aufgerufene Arrows: geschätzt 1 bis 3 %, erledigt (zusammen −30 % Suche).**
   - Heute erzeugt jeder Branch `(() => { return x })()`, und ein Argument ohne Referenz wird zu `((_arg) => …)(y)`.
   - Besteht ein Branch nur aus einem Ausdruck, kommt dieser direkt in die `?:`-Kette. An Statement-Position wird daraus `if`/`else` mit Blöcken.
   - TurboFan inlinet die Arrows im optimierten Code meist ohnehin. Der Gewinn liegt in der Aufwärmphase, bei den Closure-Allokationen und in der Codegröße.
   - **Messung vom 01.12.2026** (Versuch mit benannten Funktionen, siehe [entscheidungen.md](../entscheidungen.md)): Die Closures dieser IIFEs entstehen in der yugioh-Suche wirklich je Aufruf. 8 Bytes mehr je Closure trieben die Scavenges um 4,5 %, grob geschätzt ist also rund ein Drittel der allokierten Bytes IIFE- und Callback-Closures. Dasselbe gilt für die IIFEs der Listenschleifen aus `inlinedListCallToJs`, die als Anweisung ebenfalls ohne Closure auskämen. Im Profil fiele ihre Zeit dann von selbst der umgebenden Funktion zu.
   - **Erster und zweiter Teil erledigt (12.12.2026):** Listenschleifen als Rückgabewert (Suche −6,8 %) und als Definition (−6,0 %), siehe Erledigt. Die Schätzung „1 bis 3 %“ war für Listenschleifen zu niedrig.
   - **Listenschleifen mitten in Ausdrücken, inzwischen erledigt** (Zählung im yugioh-Such-Bundle nach dem zweiten Teil): 113 als Argument eines Aufrufs (`x.filter(…).length()`), 17 als Feld eines Records, 11 als Operand, 8 unter `!`, 16 als Liste einer weiteren Schleife (Kette), alle unbedingt ausgewertet; 40 bedingt (in `?:`, `&&`, `||`). Unbedingte ließen sich vor die Anweisung ziehen (`let _listN; _listN: {…}`, dann `f(_listN)`): Dafür braucht der Emitter einen Sammelpunkt für vorgezogene Anweisungen je Anweisung, und das Vorziehen ändert die Reihenfolge gegenüber Argumenten links davon (sichtbar nur bei Seiteneffekten wie `log`, `nowMs`). Bedingte bleiben IIFEs. Erst Labor am Bundle.
   - **Dritter Teil erledigt (20.12.2026):** Branch-Arme als Wert einer Definition und als Ergebnis eines Listen-Callbacks (Suche −8,5 %), siehe Erledigt.
   - **Vierter Teil erledigt (20.12.2026):** gemeinsamer Ausgang `Exit` (Suche −4,2 %), siehe Erledigt.
   - **Letzter Teil erledigt (20.12.2026):** Vorziehen aus Ausdrücken samt bedingten Positionen (Suche −9,4 %), siehe Erledigt. Damit sind auch die beiden offenen Punkte oben (Listenschleifen und Branch-Arme mitten in Ausdrücken) erledigt. IIFEs gibt es nur noch auf oberster Ebene eines Moduls und ohne Typinformation.
   - Fixture: `branching`.
2. **In-place für den Akkumulator von `aggregate`: geschätzt 1 bis 3 %.**
   - Den Startwert einmal kopieren, danach in-place weiterarbeiten. Das gilt, solange der Callback den Akkumulator nur als Quelle von `setElement`, `setField` oder Spread verwendet oder unverändert zurückgibt.
   - Aus `setElement` in der Schleife wird so O(n) statt O(n²). Größte Stelle: `accumulator.setElement(gameCardId newCard)` in `game-logic.jul`.
   - Entwurf und Absicherung: [backlog/inplace-mutationen.md](../backlog/inplace-mutationen.md). Stufe 2 dort (Besitz über Funktionsgrenzen) nur, wenn die Spreads aus Parametern nach den stabilen Objektformen noch oben im Profil stehen.
   - Fixture: `record-update.jul`.
3. **Konstante Literale aus Funktionen herausziehen: höchstens etwa 1 %.**
   - Beispiel: `getController` baut bei jedem Aufruf ein neues `fieldQuery`-Objekt.
   - **Haken:** `equal` vergleicht mit `===`, die Identität ist also beobachtbar. Zwei Aufrufe lieferten danach dasselbe Objekt.
4. **`params` der Builtins entfernen.** Rund 540 `_createFunction`-Aufrufe in `runtime.ts`, die Vorbedingungen stehen im `TODO`. Betrifft nur Ladezeit und Bundle-Größe, im Lauf ist kein Gewinn zu erwarten.

**Außerhalb des Emitters:**
- **Parallelisierung:** Die Paare eines Matches sind je Seed unabhängig. Auf mehrere Prozesse oder `worker_threads` verteilt, ist das der größte Hebel für die Paare-Läufe (22 Kerne). Ein erster Schritt braucht keine Sprachänderung: mehrere Prozesse mit getrennten Seed-Bereichen, gestartet aus `measure-ai.js`.
- **`getSearchKey`** in der KI baut einen Text als Schlüssel, das ist Nutzercode.

**Kein Gewinn zu erwarten:**
- `?.['x']` durch `.x` ersetzen, wo der Typ nicht optional ist: V8 faltet die Prüfung.
- Minifizierung.
- Wasm: Die Zeit steckt in Objektformen und Kopien, nicht in Zahlen.

## Grenzen der Fixtures

`record-update` und `field-access` liefern nur einen Wert aus dem neuen Record, V8 kann die Kopie daher
teilweise wegoptimieren. Zeigt sich bei einer Änderung dort kein Effekt, aber im yugioh-Profil schon, ist
die Fixture zu optimistisch und bekommt ein Ergebnis, das den Record behält (`select` in
`bench-runtime.ts`). `countAbove` hat 100 Elemente je Aufruf und zeigt keine Closure-Kosten, dafür gibt es
`countSmall`.

`list-search/removeIfPresent` zeigt die IIFE einer Definition nicht (12.12.2026: alt und neu gleich), in der
yugioh-Suche brachte ihr Wegfall −6 %. Vermutlich räumt V8 die IIFE in einer kleinen Funktion, die nur für sich
gerufen wird, selbst weg (Inlining, Escape-Analyse). `board-update/removeCards` ruft dieselbe Hilfsfunktion
fünfmal je Board aus einer größeren Funktion, wie `removeBoardCards` in der Engine, und zeigt den Gewinn (−18 %).
Für IIFE- und Closure-Umbauten taugen deshalb nur Fixtures, die eine Hilfsfunktion aus mehreren Stellen einer
größeren Funktion rufen. Der Nachweis bleibt das A/B am yugioh-Bundle (`ab-search.js --base-bundle`).

## Abnahme je Schritt

`node --run test`, `npm run typecheck`, `npm run bench` und `npm run bench-runtime` mit `--save`,
`npm run check-runtime-purity` nach Änderungen an `runtime.ts`, yugioh bauen und `jul test`
(ungepinnter Compiler, bricht bei Änderungen sofort sichtbar), danach den yugioh-Bench.
