# Entscheidungen

Getroffene Entscheidungen, vor allem verworfene Ideen, je mit Begründung, damit sie nicht neu
diskutiert oder neu gebaut werden. Ein Eintrag steht für sich: Die Begründung steht hier, nicht nur in
einem Backlog-Dokument, das später gelöscht werden kann. Ausführliches bleibt im verlinkten Dokument.

Abgrenzung: [design-principles.md](design-principles.md) sagt, *wie* entschieden wird. Hier steht,
*was* entschieden wurde. Ideen ohne Entscheidung gehören nach [backlog/](backlog/).

Neue Einträge oben. Je Eintrag: Titel, Datum, Ergebnis (verworfen, angenommen), Idee, Begründung
(bei Performance mit Messung), was stattdessen gilt, Verweise.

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
  `assume`) und webpack-Modulfunktionen bleiben ohne Namen.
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
  aufgewertet (Punkt 2 in [js-performance-plan.md](wip/js-performance-plan.md)).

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
  bauen, und bei gleichen Ausgabepfaden überschriebe eine Datei die andere. Der Playground zeigt
  `JUL5200` weiter in der Fehlerliste, weil Tests dort erst auf „Prüfen“ laufen.
- **Messung:** `bench` und `bench-runtime` vor und nach dem Umbau ohne Änderung über das Rauschen
  hinaus, für fehlerfreien Code ist das erzeugte JS gleich.
- **Später möglich:** An einer Fehlerstelle statt `undefined` mit der Prüfmeldung abbrechen.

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
