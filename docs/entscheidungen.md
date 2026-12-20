# Entscheidungen

Getroffene Entscheidungen, vor allem verworfene Ideen, je mit Begründung, damit sie nicht neu
diskutiert oder neu gebaut werden. Ein Eintrag steht für sich: Die Begründung steht hier, nicht nur in
einem Backlog-Dokument, das später gelöscht werden kann. Ausführliches bleibt im verlinkten Dokument.

Abgrenzung: [design-principles.md](design-principles.md) sagt, *wie* entschieden wird. Hier steht,
*was* entschieden wurde. Ideen ohne Entscheidung gehören nach [backlog/](backlog/).

Neue Einträge oben. Je Eintrag: Titel, Datum, Ergebnis (verworfen, angenommen), Idee, Begründung
(bei Performance mit Messung), was stattdessen gilt, Verweise.

## Eigener Bundler statt webpack

- **20.12.2026, angenommen** (umgesetzt, `bundle` in `src/compiler/bundler.ts`, Resolver in
  `src/compiler/module-resolver.ts`).
- **Idee:** Der Compiler bündelt selbst, ohne webpack, `source-map-loader` und `es-module-lexer`, mit
  einem Bundler für CLI, `jul test` und Playground. Er liest nur über den `ProjectHost`, läuft also
  auch im Browser und ohne IO im Test.
- **Begründung:** Fast die Hälfte des Builds war webpack, vor allem das Laden von webpack selbst und
  das Neueinlesen der Maps. Was webpack dafür löst, hat JUL für den eigenen Code schon: Den Modulgraphen
  kennt `loadFile`, die Runtime schneidet `shakeRuntime` zu, die Zuordnungen für die Map liegen als
  `SourceMapping` vor.
- **JUL-Module** (`.jul`, `.json`, `.yaml`) per Scope Hoisting: Runtime auf oberster Ebene, danach jedes
  Modul in Importreihenfolge in einem Block `{ … }`, der seinen Wert in `var $$m<id>` ablegt. Ein Import
  wird am Anfang des Blocks einmal gebunden (`const a = $$m3.a`). Die Reihenfolge ist eindeutig, weil
  Zyklen verboten sind (Eintrag unten). Der Block macht `const`/`let` lokal, nichts wird umbenannt, im
  Debugger heißen die Namen wie im Quelltext. `$$` erzeugt der Emitter sonst nie. Verworfen: jeden Namen
  auf oberster Ebene umbenennen wie webpack. Das bräuchte für jede Referenz die Unterscheidung zwischen
  oberster Ebene und lokal, und die Namen trügen im Debugger Präfixe.
- **Fremde Module** (`.ts`/`.js`, bei `browser` auch npm-Pakete) je in einer Modulfunktion, die
  `$$require(id)` beim ersten Zugriff aufruft, wie `__webpack_require__` oder `__commonJS` bei esbuild.
  Geschrieben wird weiter ESM, CommonJS ist nur die innere Form im Bundle. Umgeschrieben wird mit
  `transpileModule` (`module: CommonJS`, `esModuleInterop`): ESM-Imports sind live, jede Verwendung von
  `import { x }` muss zu `a.x` werden, und das braucht eine Scope-Analyse, die TypeScript fertig liefert.
  Ein CommonJS-Paket passt ohne Umschreibung, Zyklen in fremdem Code gehen wie in Node. Grenzen: `await`
  auf oberster Ebene (JUL3185) und `import.meta` (JUL3186) sind Fehler, das Bundle ist ganz strict, aus
  einem fremden Modul fällt nichts Ungenutztes heraus.
- **npm-Pakete je Plattform:** bei `node` extern, Node lädt sie zur Laufzeit aus `node_modules`. Damit
  gehen `await` auf oberster Ebene, `__dirname`, dynamisches `require`, optionale Abhängigkeiten und
  native Addons, und der Build läuft nicht durch `node_modules`. Bei `browser` gebündelt, Node-Module
  sind ein Fehler (JUL3182). Fremder Code darf keine `.jul`-Datei importieren (JUL3183): JUL ruft fremden
  Code, nicht umgekehrt. npm-Pakete werden aufgelöst, aber weder geparst noch geprüft, ihre Typen
  bleiben `Any`.
- **Der Loader löst fremde Imports schon auf**, mit demselben Resolver und für jede Plattform der Ziele,
  damit der Editor einen falschen Import sofort zeigt und nicht erst der Build.
- **Tests über ein Bundle:** `jul test` und der Playground bündeln die Testdateien als Einstiege, damit im
  Test derselbe Code läuft wie im Build. Verworfen: weiter jedes Modul einzeln laden (Hooks in der CLI,
  Blob-URLs im Playground). Dafür müsste der Testlauf fremden Code ebenso übersetzen und jeden Import
  über den Resolver lenken, zwei Wege zum Ausführen, die auseinanderlaufen können. Ein Ladefehler trifft
  nur die Einstiege, die das gescheiterte Modul importieren. Danach brauchte niemand mehr die Ausgabe je
  Datei, der Emitter kennt nur noch den Block im Bundle.
- **Source Map in einem Durchgang:** die `SourceMapping`s der JUL-Module und die Maps von
  `transpileModule`, je um die Startzeile verschoben, die Runtime zeilengleich über ihre eigene Map bis
  `runtime.ts`. npm-Pakete ohne Map.
- **Messung** (yugioh, gegen den letzten Stand mit webpack, `ddf3ab7`, je Prozess mit Start, Median aus
  7 Läufen abwechselnd): Build `jul-config.yaml` 2,83 s → 1,89 s, `search-bench` 2,62 s → 1,69 s.
  Beispiele in `jul-examples` je etwa 1,1 s → 0,57 s. Bundle 3,82 → 3,86 MB (+1 %), Map 4,09 → 1,49 MB.
  Suche (`ab-search.js`, beide Bundles fertig, 16 Runden): +1,8 % (95 %: −1,5 bis +5,1 %), kein
  Unterschied nachweisbar, `inputs_hash` gleich. `engine-bench`, `bench` und `positions` liefern bis auf
  die Zeiten dieselbe Ausgabe, die Engine-Zeiten im Median aus 10 Läufen gleich. yugioh und die
  UI-Beispiele im Browser wie vorher, die Node-Beispiele mit derselben Ausgabe.
- **webpack bleibt nur** als devDependency für `npm run check-browser` in Compiler und Language Server,
  das prüft, ob sich der Browser-Einstieg bündeln lässt, wie es die Homepage tut.
- **Verweise:** `bundler.test.ts`, `module-resolver.test.ts`, Fehlercodes JUL3181 bis JUL3186 in
  `error-codes.md` der Homepage, Abschnitt „Build“ im Handbuch.

## Ziele in der Config (targets)

- **20.12.2026, angenommen** (umgesetzt, `jul-config-schema.json`, `config.ts`).
- **Idee:** Die Config beschreibt einen Build (Einstieg, gemeinsame Optionen), `targets` die Ziele, je
  mit `platform` (`node`, `browser`), `outputFolder` und `cli` (nur `node`). `targets` ist Pflicht, ein Ziel
  ist eine Liste mit einem Eintrag. Mehrere Einstiege bleiben mehrere Configs.
- **Begründung:** Ob ein npm-Paket ins Bundle kommt, welche Bedingungen in `exports` gelten und welche
  Form das Bundle hat, hängt an der Plattform. Ein Projekt kann für beide bauen.
- **Verworfen: Ziele mit Namen und `--target`** für ein einzelnes Ziel. `jul` baut immer alle Ziele, wer
  eines allein bauen will, legt eine eigene Config an (`--config`). Ohne Namen gibt es nichts, das
  eindeutig sein oder zur Option passen muss.
- **Verworfen: ein einziges Ziel je Config.** Dann prüfte jede Plattform denselben Code erneut, und die
  Liste lässt Raum für Native Binaries (eigenes Vorhaben, eine Plattform `native` mit eigener Regel für
  Pakete: Ein Bundle in einer ausführbaren Datei muss eigenständig sein).
- Geprüft wird einmal, gebündelt je Ziel. Ausgabeordner zweier Ziele dürfen weder gleich sein noch
  einander enthalten. `jul test` und `jul todo` lassen alle Ausgabeordner aus, `jul test` läuft immer
  unter Node. Ohne `jul-config.yaml` (Language Server) gibt es kein Ziel, dann prüft der Loader keine
  Plattform.

## Runtime im Compiler zuschneiden

- **27.09.2026, angenommen** (umgesetzt, `shakeRuntime` in `src/runtime/runtime-shaking.ts`).
- **Idee:** Ins Bundle kommt nur der Teil der Runtime, den das Programm erreicht. Der Compiler
  entscheidet das selbst, statt es dem Tree-Shaking eines fremden Bundlers zu überlassen.
- **Umsetzung:** `shakeRuntime` zerlegt `runtime.js` mit dem TS-Parser in Deklarationen und behält
  die, die von den Runtime-Namen der Module aus erreichbar sind (`getUsedRuntimeNames` je Modul).
  Erreichbarkeit geht nach Namen, das schätzt nach oben ab. Eine weggelassene Deklaration wird durch
  ihre Zeilenumbrüche ersetzt, die Map der Runtime gilt weiter.
- **Voraussetzung:** Die Runtime hat beim Laden keine Seiteneffekte, jeder Aufruf auf oberster Ebene
  ist `/*#__PURE__*/` markiert (`npm run check-runtime-purity`). Verworfen: die nachgestellten Aufrufe
  (`_createFunction(map, …)`) per Konvention der Definition zuschlagen, deren Namen sie als erstes
  Argument haben. Das wäre dieselbe Disziplin in anderer Form.
- **Anders als zuerst gedacht** ohne einen beim Build des Compilers vorberechneten Graphen der
  Deklarationen: Zerlegt wird bei jedem Bündeln.
- **Grenze:** Eingebettetes JS, das auf Runtime-Namen zugreift, sieht das Zuschneiden nicht. Heute steht
  `native` nur in `core-lib.jul` und wird nie emittiert, `runJs` ist ein indirektes `eval` im
  globalen Scope.
- **Weiter offen:** Runtime in Module aufteilen oder als Paket referenzieren
  ([backlog/runtime-linking.md](backlog/runtime-linking.md)).

## Source Maps auf Statement-Ebene über Marker

- **26.09.2026, angenommen** (umgesetzt, seit dem eigenen Bundler aus den Zuordnungen aller Module in
  einem Durchgang).
- **Idee:** Stacktraces und Breakpoints zeigen auf die `.jul`-Stelle statt auf das erzeugte JS, wie bei
  fast allen Sprachen, die nach JS kompilieren.
- **Mapping auf Statement-Ebene:** jeder Ausdruck auf oberster Ebene und in einem Funktionsrumpf, auf
  seinen Anfang. Das reicht für die richtige Zeile im Stacktrace und Breakpoints pro Zeile. Ausdrucksebene
  ist eine spätere Stufe ([backlog/source-maps.md](backlog/source-maps.md)).
- **Marker im erzeugten String, verworfen: `SourceNode`.** Der Emitter setzt Strings zusammen. Mit
  `SourceNode` müsste jede Funktion des Emitters statt eines Strings einen Knoten liefern, damit eine
  Position durch alle umgebenden Strings getragen wird. Stattdessen schreibt der Emitter an jeden
  Statement-Anfang einen Marker `\u0001<row>:<column>\u0002`, ein Durchlauf über den fertigen String
  entfernt die Marker und liefert die Zuordnungen (`extractSourceMappings`). Die Steuerzeichen kommen
  in gültigem JS nur in String-Literalen vor, und dort escapt der Emitter sie.
- **Im Build eine `.map`-Datei neben dem Bundle, im Testlauf inline**, weil der Testlauf nichts schreibt.
  Für Stacktraces im Build braucht Node `--enable-source-maps`, bei `cli: true` steht es im Shebang
  (`#!/usr/bin/env -S node --enable-source-maps`).
- **Debuggen über das JavaScript Debug Terminal von VSCode**, verworfen: eigene Launch-Konfiguration oder
  eigener Debug-Adapter. Das Terminal hängt sich an jeden Node-Prozess, der darin startet, auch an
  `jul test --name …`. Die Extension meldet `.jul` für Breakpoints an.

## Zyklische Imports verboten

- **20.12.2026, angenommen** (umgesetzt).
- **Idee:** Eine Datei, die sich über ihre Importe selbst erreicht, ist ein Fehler (JUL3180), gemeldet in
  jeder Datei des Zyklus am Import, der in den Zyklus führt. Bisher lieferte der Import im Zyklus
  stillschweigend `Any`.
- **Begründung:** Das stille `Any` schwächte die Typen, ohne dass es jemand merkte. Zur Laufzeit
  wirft ein Modul im Zyklus einen `ReferenceError`, wenn es einen importierten Wert auf oberster Ebene
  liest, bevor das andere Modul ihn initialisiert hat. Ohne Zyklen ist die Reihenfolge der Module
  eindeutig, darauf baut Scope Hoisting im eigenen Bundler (Eintrag „Eigener Bundler statt webpack“ oben).
  Der Playground lehnte Zyklen beim Verknüpfen schon ab. yugioh hatte keinen.
- **Gemeldet an jedem Import im Zyklus**, nicht nur am schließenden: Welcher Import einen Zyklus
  schließt, hängt von Einstiegsdatei und Ladereihenfolge ab, CLI und Editor meldeten sonst
  verschiedenes. Erkannt wird auf den `dependencies` aller geladenen Dateien, nicht auf dem Ladeweg,
  weil der Language Server Dateien im Cache hält und ein Zyklus über eine geladene Datei nicht durch
  den Loader läuft.
- **Hält den Build auf:** Eine Ausnahme zu „Immer emittieren“ (unten). Sonst müsste der Bundler
  einen Zyklus aufbrechen können, nur um JS zu erzeugen, dessen Verhalten offen ist. Der Fehler bleibt
  ein Fehler in der Datei, damit der Editor ihn zeigt. Dass er aufhält, ist eine Eigenschaft des Codes
  (`blocksBuild` in `errorInfos`), nicht ein Sonderfall im Build.
- **Messung:** `bench` vor und nach der Erkennung im Loader ohne Änderung über das Rauschen hinaus.
- **Verweise:** Block „zyklischer Import“ in `project-loader.test.ts`, „liefert kein JS bei einem
  zyklischen Import“ in `browser.test.ts`.

## Listenfunktionen der Runtime als Schleife statt Array-Methode

- **19.12.2026, angenommen** (umgesetzt).
- **Idee:** `map`, `filter`, `filterMap`, `findFirst`, `findFirstIndex`, `findLast`, `findLastIndex`,
  `forEach`, `exists`, `all` und `aggregate` in `runtime.ts` rufen den Jul-Callback in einer `for`-Schleife
  mit `index + 1` auf, statt über `Array.prototype.map` usw. mit einem Arrow, der den Index umrechnet.
  `sort` braucht den Vergleicher, er ist benannt (`compareJs`).
- **Begründung:** Je Element fällt ein Aufruf weg, je Aufruf der Listenfunktion eine Closure. Im
  CPU-Profil verschwinden die letzten anonymen Rahmen aus Jul-Code, der Callback steht direkt unter
  `map`. Gleiches Verhalten, weil Jul-Listen keine Lücken haben und unveränderlich sind. yugioh-Suche
  (`ab-search.js --base-bundle`, `inputs_hash` gleich): Suite −2,4 % (95 %: −4,9 bis +0,4 %), in der
  Wiederholung −4,5 % (−6,4 bis −2,0 %), Menge games −5,9 % (−7,5 bis −4,6 %). `bench-runtime`:
  `callbacks/*`, `list-search/*` und `comparison/*` 10 bis 16 % schneller.
- **Verweise:** Tests im Abschnitt „Listenfunktionen mit Callback“ in `runtime.test.ts`.

## Namen für anonyme Funktionen per Zuweisung im Ausdruck

- **19.12.2026, angenommen** (umgesetzt, im Emitter immer an, ohne Schalter). Löst die Entscheidung vom
  01.12.2026 weiter unten ab.
- **Idee:** Anonyme Funktionen behalten die Form Arrow und bekommen ihren Namen per Zuweisung mitten im
  Ausdruck: `_createFunction((updatePendingTriggers$filter2 = (value) => {…}), …)`, deklariert mit `let`
  am Anfang der erzeugten JS-Funktion, in der die Zuweisung läuft. V8 übernimmt den Variablennamen als
  Funktionsnamen (NamedEvaluation). Schema wie am 01.12.
- **Begründung:** Die Kosten vom 01.12. hingen an der Form `function` (8 Bytes mehr je Closure), nicht am
  Namen. Mit Zuweisung bleibt die Closure so groß wie ohne Namen (96 Bytes, Mikrotest Node 24). Die
  Variable liest keine Closure, sie bleibt ein Register. yugioh-Suche: Suite +1,4 % (95 %: −1,4 bis
  +4,5 %) und in der Wiederholung −1,3 % (−3,6 bis +1,0 %), Menge games −0,4 % (−2,7 bis +2,0 %), je
  `ab-search.js --base-bundle`, `inputs_hash` gleich. Kein Verlust nachweisbar. Bundle +3,1 %. Im
  Suchprofil sinkt die Eigenzeit in Frames ohne Namen von 13,1 % auf 1,7 % (Labor).
- **Verworfen dabei:** `const name = …` vor der Anweisung (braucht eine Sammelstelle für Anweisungen, die
  Closure entstünde auch in nicht genommenen Zweigen), Methode `({ name() {} })` (ein Objekt je
  Erzeugung), `Object.defineProperty(fn, 'name', …)` (352 Bytes je Closure, wirkt nicht im CPU-Profil),
  Namen nur in einem Profiling-Build (gemessen würde ein anderes Bundle). Ebenso ein Schalter in
  `EmitOptions`: Die Emitter-Tests prüften dann eine Ausgabe, die es im Build nie gibt.
- **Bekannte Lücken:** Ist bei benannten Argumenten (`((_arg0, …) => f(…))(…)`) die aufgerufene Funktion
  selbst ein Literal, steht ihre Zuweisung im Arrow, die Deklaration außen: korrekt, nur eingefangen
  (Kontext statt Register), selten, nicht gemessen. Hilfs-Arrows ohne JUL-Code (`(_v) => …` in
  `assume`) und die Modulfunktionen fremder Module im Bundle bleiben ohne Namen.
- **Verweise:** `reserveFunctionName` und `withFunctionNameScope` in `emitter.ts`, Tests im Abschnitt
  „Namen anonymer Funktionen“ in `emitter.test.ts`, yugioh `docs/jul-findings.md` Finding 93.

## Branching: `?` am Zeilenende hinter den Argumenten

- **02.12.2026, angenommen** (umgesetzt).
- **Idee:** `x ?` statt `?(x)`, ohne das frühere Auto-Spread. Vor dem `?` steht eine Argumentliste,
  ein einzelner Ausdruck braucht keine Klammer: `x ?` ist ein Argument, `(a b) ?` sind zwei, `[a b] ?`
  ist eines, eine Liste. Ebenso `TypeOf(x) :?`. Das `?` steht mit einem Leerzeichen davor am
  Zeilenende und greift nach links bis zum `=`, `=>` oder `:` davor, sonst über die ganze Zeile. Hinter
  einer Aufrufkette mit Gliedern in Folgezeilen ist es verboten (JUL1123).
- **Begründung:**
  - In yugioh haben 2113 von 2114 Branchings genau ein Argument. Der Normalfall wird kürzer und
    kommt ohne Klammer aus.
  - Man liest in Datenrichtung, und das `?` am Zeilenende leitet die Branches ein wie `=>` den Rumpf.
  - Das Problem des alten `x ?` war das Auto-Spread, nicht die Stellung: Ob `x` eine
    Argumentkollektion ist, entschied der Laufzeitwert. Jetzt entscheidet die Klammerart, an der
    Stelle und vor der Laufzeit.
  - Die Einwände gegen `(x) ?` (Eintrag darunter) gelten für `(a b) ?` weiter, betreffen aber nur die
    Fälle mit mehreren Argumenten: in yugioh einen, in der core-lib drei Typ-Branchings.
- **Verworfen dabei:** Mehrere Werte nur als Tupel (`[a b] ?`). Eindeutig, aber die Köpfe würden zu
  `[[Deck Deck AgentKind AgentKind]]`.
- **Umstellung:** `scripts/migrate-branching-postfix.mjs`. Die alte Schreibweise wird weiter gelesen
  und gemeldet (JUL1121).

## Branching mit nachgestelltem Fragezeichen: `(x) ?`

- **02.12.2026, verworfen** (nicht gebaut).
- **Idee:** Die Argumente des Branchings stehen in Klammern vorne, das `?` dahinter:
  `(a b) ?` statt `?(a b)`, mit den Branches eingerückt darunter. Wie beim früheren `x ?` liest man in
  Datenrichtung, erst den Wert, dann die Fallunterscheidung. Die Zeile hätte dieselbe Form wie
  Funktionsliteral `(a b) => …` und Destructuring `(a b) = …`: Klammer, Operator, Rest. Das `?` stünde
  am Zeilenende direkt vor den Branches und würde sie einleiten wie `=>` den Rumpf, statt durch die
  Argumentliste von ihnen getrennt zu sein. Auto-Spread käme damit nicht zurück, die Argumentliste
  stünde ausdrücklich da.
- **Begründung:**
  - Gleiche Form, entgegengesetzte Bedeutung: In `(a b) =>` und `(a b) =` ist die Klammer ein Muster
    und legt `a` und `b` neu an. In `(a b) ?` wäre sie eine Argumentliste, die vorhandene `a` und `b`
    auswertet, das Muster steht in den Branch-Köpfen. `(a b) = pair` und `(a b) ?` sähen bis zum
    Operator gleich aus. Ob die Klammer Namen anlegt oder benutzt, entschiede erst das Zeichen danach,
    das verstößt gegen [Klarheit](design-principles.md).
  - Die Klammer kodiert die Rolle: Eine Argumentliste steht hinter etwas (`f(x)`), Parameterliste und
    Destructuring-Ziel stehen vorne. In `?(x)` steht das `?` an der Stelle des aufgerufenen Teils, als
    Platzhalter für die Branches darunter. Das ist kein gewöhnlicher Aufruf, die Rolle der Klammer ist
    aber eindeutig. In `(x) ?` stünde eine Argumentliste vorne, wo sonst nur Muster stehen. Dass die
    Branches außerhalb der Klammer stehen, gilt für beide Schreibweisen und spricht für keine.
  - Ein `(…)` am Zeilenanfang wäre dreifach mehrdeutig (Parameterliste, Destructuring, Branching). Der
    Parser müsste weiter vorausschauen, Fehlermeldungen würden ungenauer.
  - Mit `?` vorne sieht man schon am ersten Zeichen, dass verzweigt wird. Verschachtelte Branchings
    haben ihr `?` in derselben Spalte wie ihre Einrückung, statt am Ende unterschiedlich langer Zeilen.
- **Stattdessen:** Zunächst blieb `?(…)`. Noch am selben Tag ersetzt durch `x ?` mit `(a b) ?` nur
  für mehrere Argumente (Eintrag darüber): Dort trifft der Einwand nur die seltenen Fälle.
- **Nebenbefund:** Benannte Argumente im Branching (`(a = 4 b = 6) ?`) nutzt in yugioh keines der rund
  2100 Branchings. Sie bleiben erlaubt, weil die Argumentliste dieselbe Argumentkollektion bildet wie
  bei `f(…)` und ein Verbot eine Sonderregel wäre.

## Gefaltete Werte emittieren

- **01.12.2026, verworfen** (nicht gebaut, nicht gemessen).
- **Idee:** Ein Aufruf, den der Checker per constant folding ausgerechnet hat (`tryFoldCall`), wird
  als Konstante emittiert statt als Aufruf: `addInteger(2 3)` zu `5` statt `addInteger(2, 3)`.
- **Begründung:**
  - Nicht reproduzierbar: Das Faltbudget gilt global pro Check-Lauf, ein erschöpftes Budget heißt
    still „nicht gefaltet“. Dieselbe Datei bekäme je nach Projekt und Prüfreihenfolge anderen Code.
  - Tests liefen über einen anderen Weg: Gefaltet wird über `functionLiteralToEvaluableJs`, ohne
    Typinformation, Dispatch und Tail-Call-Schleife. Ein gefalteter Testaufruf prüfte diesen Weg
    statt des erzeugten Codes, und die Coverage meldete die getestete Funktion als nicht gelaufen.
  - Geringer Nutzen: Reine Aufrufe mit konstanten Argumenten stehen vor allem in Tests und
    Konstanten auf oberster Ebene, die einmal beim Laden laufen. In heißem Code hängen die Argumente
    von Laufzeitwerten ab. Ein großer gefalteter Wert stünde dagegen wörtlich im Bundle.
- **Stattdessen:** Folding bleibt Sache des Checkers und macht nur Typen genauer. Der Emitter liest
  den gefalteten Typ nicht als Wert.

## Namen für anonyme Funktionen im erzeugten JS

- **01.12.2026, verworfen** (gebaut in `ffbb1a3`, danach zurückgenommen). Abgelöst am 19.12.2026 durch
  die Zuweisungsform, siehe „Namen für anonyme Funktionen per Zuweisung im Ausdruck“ oben.
- **Idee:** Callbacks, Branch-Arme, die Auswertung des Branch-Arguments und die inline erzeugten
  Listenschleifen als benannte Funktionsausdrücke ausgeben (`function updatePendingTriggers$filter2() {…}`),
  damit sie in CPU-Profilen und Stacktraces nicht als „(anonymous)“ stehen. Im yugioh-Suchprofil lagen
  32,7 % der Eigenzeit in anonymen Frames (14 % Listenschleifen, 11 % Branch-Arme, 6 % Callbacks).
  Schema: `<innerste benannte Funktion>$<aufgerufene Funktion|branch|branching|fn><Zähler>`. Ein `$` in der
  Mitte kommt in JUL-Namen nicht vor, Konflikte waren also ausgeschlossen.
- **Begründung:** Die yugioh-Suche wurde 2,7 % langsamer (95 %: +1,9 bis +3,7 %, `ab-search.js
  --base-bundle`, 14 Runden), das Bundle 4,5 % größer. Ursache ist die Funktionsart, nicht der Name: Eine
  `function`-Closure ist 8 Bytes größer als ein Arrow (Platz für `prototype`, 112 statt 104 Bytes mit
  Kontext), anonyme und benannte `function` kosten gleich viel. Die IIFEs werden je Aufruf wirklich
  allokiert, die Scavenges stiegen um 4,5 %.
- **Stattdessen:** In yugioh ordnet `scripts/bench/source-map.js` anonyme Frames über die Source Map der
  JUL-Zeile und der umgebenden Definition zu, ohne Laufzeitkosten.
- **Folge:** Branch-Arme und Listenschleifen als Anweisungen statt als IIFE auszugeben, ist damit
  aufgewertet (Punkt 1 in [js-performance-plan.md](wip/js-performance-plan.md)).

## Coverage für `jul test`

- **01.12.2026, angenommen** (umgesetzt, `jul test --coverage`).
- **Idee:** Melden, welcher JUL-Code in keinem Test läuft, vor allem welche Arme von `?`.
- **Einheit ist das Funktionsliteral**, gezählt wird jeder Aufruf. Branch-Arme sind Funktionsliterale,
  damit ist Branch-Coverage enthalten, auch für den flachen Rest nach einem Wächter. Zähler je Statement
  gibt es nicht: Ein JUL-Rumpf läuft ohne `return` mittendrin ganz durch, Zeilen werden aus den
  Funktionsliteralen abgeleitet.
- **Zähler im Emitter, verworfen: V8-Coverage.** Der Emitter bildet Arme oft nicht als eigene
  JS-Funktion ab (Dispatch, if-Blöcke, Tail-Call-Schleifen, inline Listenschleifen). V8-Daten müssten
  über jede dieser Formen auf JUL zurückgerechnet werden, ein Zähler am Rumpf zählt in jeder Form
  dieselbe Einheit. Ohne `--coverage` emittiert der Emitter nichts davon.
- **Basis der Quote** sind die instrumentierten Funktionsliterale. Arme, die der Dispatch weglässt,
  zählen nicht, der Checker meldet sie schon als unerreichbar (JUL5152).
- **Gemessen wird das ganze Projekt**, auch Dateien, die kein Test importiert (sie gehen mit 0 ein),
  ohne `*.test.jul` und ohne eingebundene `.ts`/`.js`/`.json`/`.yaml`. Kosten an yugioh: 5,4 s auf
  5,9 s.
- **Nur Bericht, verworfen: Gate mit Mindestquote, lcov, HTML-Bericht, Coverage im Playground.** In der
  Konsole steht nur die Gesamtzahl in der Schlusszeile (abgerundet, 100 % nur, wenn alles lief), Details
  zeigt VSCode über das Coverage-API des Test Explorers.

## Immer emittieren

- **17.11.2026, angenommen** (umgesetzt).
- **Idee:** Fehler halten den Emit nicht mehr auf. `jul` (Build), `jul test` und der Playground
  erzeugen JS auch aus Code mit Syntax- oder Typfehlern, nur `jul check` emittiert nicht. Die Fehler
  werden weiter gemeldet, der Exit-Code ist dann 1 („build finished with errors“, „tests finished
  with errors“). Der Schweregrad `error` heißt damit „Exit-Code 1“, nicht mehr „kein Emit“.
- **Begründung:** Im Playground sperrte ein beim Prüfen schon fehlschlagender Test (`JUL5200`) den
  Knopf „Prüfen“, und in fast jeder Übung des Tutorials ist das der Ausgangszustand. Ein Programm,
  das zum Teil kaputt ist, soll trotzdem laufen, soweit es eben läuft.
- **Was an einer Fehlerstelle gilt:** Das Verhalten ist undefiniert, sinnvolles JS wird dort nicht
  erzeugt. Zwei Dinge sind trotzdem garantiert: Der Emitter stürzt nicht ab, und die Ausgabe ist
  gültiges JS, sonst scheitert das Bündeln und auch der intakte Teil läuft nicht. Eine Lücke wird
  `undefined`, ein Import einer fehlenden Datei liefert `undefined` für jeden importierten Namen.
  Zwei Versuchsreihen mit zusammen 53 kaputten Eingaben fanden zehn Abstürze im Emitter, je einer ist
  jetzt ein Test („Emitter mit Fehlern im Code“ in `emitter.test.ts`, gültiges JS geprüft mit dem
  Parser von TypeScript).
- **Ausnahmen:** Projektfehler halten Build und Testlauf weiter auf. Ohne Einstieg gibt es nichts zu
  bauen. (Gleiche Ausgabepfade waren ebenfalls ein Projektfehler, bis der eigene Bundler die
  Ausgabe je Datei abschaffte.) Der Playground zeigt
  `JUL5200` weiter in der Fehlerliste, weil Tests dort erst auf „Prüfen“ laufen.
- **Messung:** `bench` und `bench-runtime` vor und nach dem Umbau ohne Änderung über das Rauschen
  hinaus, für fehlerfreien Code ist das erzeugte JS gleich.
- **Später möglich:** An einer Fehlerstelle statt `undefined` mit der Prüfmeldung abbrechen.

## Lernressourcen mit Compiler im Browser

- **16.11.2026, angenommen** (umgesetzt in `jul-homepage/docs`).
- **Idee:** Tutorial, Handbuch und Beispiele mit Playgrounds, die im Browser prüfen und ausführen, ohne
  Server.
- **Monaco, verworfen: VSCode im Browser** (`monaco-vscode-api`, `monaco-languageclient`). Das wäre nur
  nötig, um `server.ts` unverändert zu betreiben, und kostet mehrere MB. Stattdessen laufen die
  Feature-Module des Language Servers im Compiler-Worker, eine dünne Schicht setzt sie auf die
  Monaco-Provider um. Daraus folgt die Regel, dass diese Module nicht an der LSP-Verbindung hängen.
- **Shiki, verworfen: Prism**, der Standard in Docusaurus. Prism versteht keine TextMate-Grammatik, mit
  Shiki bleibt `jul.tmLanguage.json` der Extension die einzige Quelle, auch für Monaco.
- **Zwei Worker:** Der Compiler blockiert sonst beim Prüfen der core-lib und beim Tippen die Seite, der
  Nutzercode läuft getrennt, damit eine Endlosschleife per `terminate()` endet.
- **Im Browser wird nicht gebündelt.** Die Module bekommen Blob-URLs, die Importpfade werden im Code
  ersetzt. Eine Import-Map ging nicht, in Workern gilt sie nicht.
- **Mehrere Dateien untereinander, verworfen: Reiter.** Tutorial und Beispiele haben wenige kurze
  Dateien, so steht alles gleichzeitig im Blick, auch die schreibgeschützte Testdatei einer Übung, deren
  Testnamen die Anforderungen sind.
- **Tests auf Knopfdruck**, sonst läuft der Code nach jeder Prüfung von selbst. Die Testnamen stehen
  vorher als Checkliste der Anforderungen da, „Prüfen“ hakt sie ab.
- **Keine semantischen Tokens im Playground.** Monaco färbt im Standalone-Betrieb einen Tokentyp ohne
  Theme-Regel in der Standardfarbe statt in der Farbe der Grammatik, die Playgrounds sähen anders aus als
  die statischen Blöcke daneben.
- **Immer dunkel**, ohne Umschalter: Logo und Farben sind für dunklen Grund gemacht, jede Farbe müsste
  sonst in zwei Modi gepflegt werden.
- **Beispiele werden aus `jul-examples` erzeugt**, verworfen: von Hand kopieren. Beim Erzeugen werden sie
  gebaut, ausgeführt und getestet, damit keines veraltet.
- **Reihenfolge des Tutorials** nach Abhängigkeiten: `test` und `equal` kurz im ersten Kapitel, weil
  jede Übung Tests hat. Typen vor Verzweigung, weil auf oberster Ebene ein Name ohne Typguard den Typ
  seines Literals hat und ein Wertzweig daneben unerreichbar wäre (JUL5152). Verzweigung vor eigenen
  Funktionen, weil Zweige Funktionen sind. Klammern, Records und Tupel ohne eigenes Kapitel, sie kommen
  mit Aufrufen, Listen und Typen.

## Der deklarierte Rückgabetyp gilt immer

- **03.11.2026, angenommen** (umgesetzt).
- **Idee:** Hat eine Funktion einen deklarierten Rückgabetyp, ist er der Typ jedes Aufrufs. Der
  Rumpftyp wird nur dagegen geprüft und verlässt die Funktion nicht, auch dann nicht, wenn die
  Prüfung fehlschlägt: Der Fehler gehört an die Rückgabe, nicht an jeden Aufrufer. Ohne Deklaration
  gilt der Rumpftyp. Vorher war die Deklaration nur eine Obergrenze, der Aufruf trug den engeren
  Rumpftyp, außer bei `Any` oder Platzhaltern im deklarierten Typ. Ein rekursiver Aufruf sah damit
  einen anderen Typ als ein Aufrufer von außen.
- **Begründung:** Prinzip „Signatur statt Rumpf“ ([design-principles.md](design-principles.md),
  Klarheit): Der Typ eines Aufrufs hing an Code, der woanders steht, und Aufrufer verließen sich auf
  Zusagen, die die Signatur nicht gab. In yugioh ging so ein `PendingTrigger` als `EffectIdentifier`
  durch.
- **Messung** (Versuch vor dem Umbau, Bench yugioh): parse+check geteilt von 934 auf 635 ms,
  ungeteilt von 12,5 auf 9,9 s. `getTypeError` im Checker-Snapshot von 6048 auf 5998.
- **Was stattdessen gilt:** Wer die genauere Aussage will, schreibt sie in die Signatur, mit
  `TypeOf(x)` oder bedingt mit `:?`. Eine grobe Deklaration (`:> Any`) gibt ab jetzt genau das weiter,
  das zeigt sich als `JUL5010` beim Aufrufer. Ein gefalteter Aufruf liefert weiter seinen
  ausgewerteten Wert.
- **Folgen:** Im Versuch an yugioh 3 Fehler, 37 Warnungen und 2 überflüssige `assume`. Alle ließen
  sich durch genauere Signaturen beheben (Platzhalter wie `TypeOf(values)/ElementType`, bedingt mit
  `:?`) oder waren echte Befunde, darunter der Verstoß gegen einen geschlossenen Record oben.

## Formatter: die Form folgt einem Zeichen

- **26.10.2026, angenommen** (umgesetzt, `src/formatter`, Language Server `formatting.ts`).
- **Idee:** Klammerlisten und Aufrufketten zwischen ein- und mehrzeiliger Form umstellen, ohne jedes
  Feld von Hand umzubrechen. Ein Zeilenumbruch direkt hinter der öffnenden Klammer (bei Ketten: hinter
  der Basis) macht die Form mehrzeilig, sonst ist sie einzeilig. Umbrechen heißt Enter, zusammenziehen
  heißt den Umbruch löschen (wie die „magic trailing comma“ bei Black).
- **Verworfen: eine Zeilenbreite.** Der Nutzer entscheidet die Form, der Formatter stellt sie nur her.
- **Abweichungen sind Fehler, aber vollständig geparst** (JUL1112, JUL1113): Der Baum enthält alle
  Felder, damit der Formatter sie umstellen kann. Als `error` bleibt die kanonische Form eindeutig.
  QuickFixes dafür gibt es nicht, das Formatieren deckt sie ab.
- **Durchgänge statt rekursivem Renderer:** Je Durchgang wird die äußerste falsch geformte Liste je Pfad
  neu geschrieben und neu geparst, Edits überlappen so nie. Felder werden wörtlich übernommen, nur
  verschoben.
- **Sicherheitsnetz:** Weicht der Syntaxbaum ohne Positionen nach dem Formatieren ab, bleibt der Code
  unverändert. Kommentare zwischen Feldern verhindern deshalb das Zusammenziehen, sie würden zu
  Beschreibungen.
- **Enter formatiert sofort** (`onTypeFormatting`), weil VSCode die neue Zeile zwischen zwei Feldern
  nicht tiefer einrückt. Zusammenziehen löst kein getipptes Zeichen aus, nur Format-on-save.

## Ältere Entscheidungen

Bisher in den Themendokumenten verstreut, hier nur mit Kurzbegründung und Verweis.

- **Schnitt aus Wert und Typguard bei `name: T = wert`: verworfen.** Die Anzeige hätte den Typguard
  zeigen müssen, der Checker hätte also anders gerechnet, als Hover und Meldungen sagen. Es gilt
  „Signatur statt Rumpf“ ([design-principles.md](design-principles.md)).
- **`Error` als Schnitt aus nominalem Kern und Record, ein eigenes `nativeType`, `Fields` als erstes
  oder `js` als letztes Argument von `native`, Sprung nur im Language Server: verworfen.** Begründungen
  in [backlog/error-felder.md](backlog/error-felder.md), Abschnitt „Verworfen“.
- **`httpRequest$` mit zwei Streams (`progress$`, `response$`): verworfen.** Offen bliebe, welcher beim
  Beenden die Anfrage abbricht, und der Typ wird umständlicher ([backlog/http-request.md](backlog/http-request.md)).
- **Compiler-Fehler für einen `[Integer]`-Branch vor `[Float]`: verworfen**, er würde gültigen Code
  ablehnen. **Float anders darstellen (Box oder Brand): verworfen**, das verschiebt die Kosten auf Float
  und erschwert Interop ([integer-darstellung.md](integer-darstellung.md)).
- **Laufzeit-Optimierungen ohne Gewinn:** `equal`, `not` und `getElement` ausschreiben, `add` ohne
  Rest-Parameter, Index nur bei Bedarf (`fn.length`), Spreads als Literal ausschreiben, Schlüssel
  alphabetisch sortieren. Messungen in [js-performance-plan.md](wip/js-performance-plan.md), „Gemessen, kein
  Gewinn“.
