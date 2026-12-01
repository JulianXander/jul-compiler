# Entscheidungen

Getroffene Entscheidungen, vor allem verworfene Ideen, je mit Begründung, damit sie nicht neu
diskutiert oder neu gebaut werden. Ein Eintrag steht für sich: Die Begründung steht hier, nicht nur in
einem Backlog-Dokument, das später gelöscht werden kann. Ausführliches bleibt im verlinkten Dokument.

Abgrenzung: [design-principles.md](design-principles.md) sagt, *wie* entschieden wird. Hier steht,
*was* entschieden wurde. Ideen ohne Entscheidung gehören nach [backlog/](backlog/).

Neue Einträge oben. Je Eintrag: Titel, Datum, Ergebnis (verworfen, angenommen), Idee, Begründung
(bei Performance mit Messung), was stattdessen gilt, Verweise.

## Gefaltete Werte emittieren

- **01.12.2026, verworfen** (nicht gebaut, nicht gemessen).
- **Idee:** Ein Aufruf, den der Checker per constant folding ausgerechnet hat (`tryFoldCall`), wird
  als Konstante emittiert statt als Aufruf: `addInteger(2 3)` zu `5` statt `addInteger(2, 3)`.
- **Begründung:**
  - Nicht reproduzierbar: Das Faltbudget gilt global pro Check-Lauf, ein erschöpftes Budget heißt
    still „nicht gefaltet“. Dieselbe Datei bekäme je nach Projekt und Prüfreihenfolge anderen Code.
  - Abhängig vom Build-Rechner: Zeitzone, ICU-Daten und Node-Version der Faltung landeten im
    Programm. Solange nur der Typ gefaltet wird, ist eine Abweichung eine Ungenauigkeit, emittiert
    wäre sie eine Verhaltensänderung.
  - Tests liefen über einen anderen Weg: Gefaltet wird über `functionLiteralToEvaluableJs`, ohne
    Typinformation, Dispatch und Tail-Call-Schleife. Ein gefalteter Testaufruf prüfte diesen Weg
    statt des erzeugten Codes, und die Coverage meldete die getestete Funktion als nicht gelaufen.
  - Seit Code auch bei Fehlern emittiert wird ([immer-emittieren.md](immer-emittieren.md)), müsste
    zusätzlich sicher sein, dass keine Faltung über fehlerhaftem Code in die Ausgabe gerät.
  - Geringer Nutzen: Reine Aufrufe mit konstanten Argumenten stehen vor allem in Tests und
    Konstanten auf oberster Ebene, die einmal beim Laden laufen. In heißem Code hängen die Argumente
    von Laufzeitwerten ab. Ein großer gefalteter Wert stünde dagegen wörtlich im Bundle.
- **Stattdessen:** Folding bleibt Sache des Checkers und macht nur Typen genauer. Der Emitter liest
  den gefalteten Typ nicht als Wert.

## Namen für anonyme Funktionen im erzeugten JS

- **01.12.2026, verworfen** (gebaut in `ffbb1a3`, danach zurückgenommen).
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
  aufgewertet (Punkt 2 in [js-performance-plan.md](js-performance-plan.md)).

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
  alphabetisch sortieren. Messungen in [js-performance-plan.md](js-performance-plan.md), „Gemessen, kein
  Gewinn“.
