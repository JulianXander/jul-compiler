# Designprinzipien

Internes Arbeitsdokument, keine Doku. Zweck: Sprachentwurfs-Fragen entscheidbar machen, ohne
dieselben Argumente jedes Mal neu herzuleiten.

Ein Prinzip ist hier nur, was eine Entscheidung **hätte anders ausfallen lassen können**. Jedes
nennt deshalb, was es verbietet und was es kostet — ein Satz ohne Preis ist keine Entscheidung,
sondern eine Beschreibung. Belegt sind sie an Fragen, die tatsächlich so entschieden wurden.

## Kurzfassung

1. **Pragmatismus** — Realer Nutzen in echten Programmen vor theoretischer Reinheit
2. **Klarheit** — Was im Code steht, ist was der Code macht
3. **Freiheit** — Unwissen ist keine Ablehnung, keine gültigen Programme verbieten
4. **Einheitlichkeit** — Keine Ausnahmen, keine Alternativen für dieselbe Sache
5. **Endzustand** — Umstellungskosten sind kein Kriterium

Die Reihenfolge ist die praktizierte Rangfolge aus dem Kollisions-Abschnitt unten; wo dort nichts
belegt ist, ist die Position ein Erfahrungswert, kein gemessener Wert.

## Die Prinzipien im Detail

### 1. Pragmatismus

Eine Sprachentscheidung muss sich an echtem Code bewähren, nicht an Symmetrie, Vollständigkeit
oder Eleganz des Regelwerks. Eine Regel, die im realen Schreiben, Lesen und Ändern von Programmen
stört, ist falsch, auch wenn sie formal sauber ist.

#### Was optimiert wird

Realer Nutzen heißt konkret:

- **Laufzeit-Performance:** wie schnell das erzeugte Programm läuft.
- **Compilezeit-Performance:** wie schnell Parser und Checker antworten, in der CLI wie beim
  Tippen im Language Server. Gemessen wird mit dem Bench, nicht geschätzt (siehe Schritt 5 unten).
- **Feedbackloop:** wie früh und wie treffend man erfährt, dass etwas falsch ist, und was
  stattdessen geht. Prüfbar an drei Fragen: Wird der Fehler beim Tippen, beim Compilieren oder
  erst zur Laufzeit sichtbar? Nennt die Meldung die eigentliche Ursache? Bleiben Completion und
  Hover nutzbar, oder liefert der Checker dort `Any`?
- **Lesbarkeit:** wie leicht sich ein Stück Code erfassen lässt. Klarheit fragt, *ob* sich die
  Bedeutung aus der Stelle ableiten lässt, Lesbarkeit fragt, *wie mühsam* das ist.
- **Mächtigkeit:** was sich überhaupt ausdrücken lässt — in der Sprache selbst, und bei Bedarf
  auch durch Verlassen der Sprache: `native(... §js ... §)` und Importe aus `.ts`/`.js`
  sind Teil davon, keine Notlösung.
- **Editierbarkeit:** wie lokal eine Änderung bleibt; eine kleine Änderung soll keine
  Umformatierung an anderer Stelle erzwingen.

#### Details

- **Realer Anlass:** Ein Konstrukt wird eingeführt, verboten oder umgebaut, weil ein realer Fall
  es verlangt — nicht „der Ordnung halber". Fehlt der Fall, bleibt die Frage liegen.
- **Pragmatismus ist nicht Kürze:** Zum Gebrauch gehört das Lesen und Verstehen. Ein Konstrukt, das
  Zeichen spart und dafür die Bedeutung verschleiert, ist nicht nützlich, sondern bequem.
  Deshalb verlor das Auto-Spread im Branching, obwohl es kürzer war.
- **Abgrenzung zu Endzustand:** Endzustand schließt *Umstellungskosten* als Argument aus, Pragmatismus
  wägt den *Gewinn*. Beides zusammen: Was dauerhaft besser zu benutzen ist, wird umgesetzt, egal
  was die Migration kostet.

#### Beispiele

- **Editierbarkeit:** Beim mehrzeiligen Funktionskopf darf `=>` eine eigene Zeile beginnen, auch
  ohne umgebrochene Rückgabetypzeile davor, damit das Löschen oder Auskommentieren dieser Zeile
  keine Umformatierung an anderer Stelle erzwingt (siehe Kollisionen).
- **Neue Syntax erst bei realem Bedarf:** Bedingte Typen sind mit `Or`/`And`/`TypeOf`
  ausdrückbar; eigene Syntax (`:?`) ist erst dran, wenn ein realer Fall ausgeschrieben unlesbar
  bleibt.
- **if ohne else:** Erzwungene Exhaustivität würde den alltäglichen Fall bedingter Ausführung
  verbieten, nur um eine Invariante zu garantieren (siehe Freiheit).

#### Kosten

Asymmetrien und Lücken bleiben stehen, bis jemand in echtem Code darüber stolpert; die Sprache
wächst auf Nachfrage, nicht nach Plan. Und die Entscheidungen hängen an der Stichprobe: yugioh
und jul-examples sind wenig Code von wenigen Autoren.

---

### 2. Klarheit

Der Leser muss die Bedeutung einer Stelle aus dem ableiten können, was dort steht. WYSIWYG: Es gibt keine verborgene Regel, die die Bedeutung von außen ändert.

#### Details: Woran man erkennt, ob es verletzt ist

- **Wertabhängige Magie:** Eine Regel darf nicht am Laufzeitwert hängen; zwei identische Zeilen müssen dasselbe bedeuten, egal welche Daten durchlaufen.
- **Nichtlokale Magie:** Eine statisch feste Regel ist Magie, wenn man zum Verstehen woanders hinsehen muss.
- **Grenze:** Implizites ist erlaubt, wenn es sich aus dem ableitet, was an derselben Stelle steht (z.B. Typinferenz).

#### Beispiele

- **Verstößt dagegen:** Auto-Spread im Branching — `_branch` entschied an `isRealObject`, ob ein Wert als Argumentkollektion oder Einzelwert behandelt wird. Dieselbe Zeile `x ?` bedeutete je nach Laufzeitwert etwas anderes.
- **Folge davon:** Die Klammer entscheidet über die Argumente, an der Stelle und vor der Laufzeit: `x ?` ist genau ein Argument, `(a b) ?` sind zwei, `[a b] ?` ist eines, eine Liste. Wo das `?` steht, war dafür nicht entscheidend.
- **Kein automatisches Escaping:** In einem `regex§`-Literal hätte `§(x)` einen Text escaped und ein `Regex` als Teilmuster eingesetzt. Dieselbe Schreibweise hätte je nach Typ von `x` etwas anderes bedeutet, bei `Any` erst zur Laufzeit. Interpolierbar ist deshalb nur ein `Regex`, ein Text kommt ausdrücklich über `escapeRegex(x)` hinein.
- **Signatur statt Rumpf:** Ein deklarierter Rückgabetyp ist der Typ jedes Aufrufs, der Rumpf wird nur dagegen geprüft. Galt der engere Rumpftyp, hing der Typ eines Aufrufs an Code, der woanders steht: Eine Änderung im Rumpf brach entfernte Aufrufer, obwohl die Signatur gleich blieb, und ein Aufrufer verließ sich auf Zusagen, die niemand gegeben hatte (in yugioh ein `PendingTrigger` als `EffectIdentifier`). Wer die genauere Aussage will, schreibt sie in die Signatur, mit `TypeOf(x)` oder `:?`. Ohne Deklaration gilt der Rumpftyp, das ist die Grenze von oben. Dasselbe gilt für den Typguard einer Definition (`name: T = wert`): `name` ist ein `T`, der Wert wird nur dagegen geprüft. Sonst behielt ein importiertes `cardEffects: Dictionary(CardEffect) = [ … ]` den Typ seines Literals, und `getField` mit einem unbekannten Schlüssel ergab `Any`. Ein Schnitt aus Wert und Typguard (`And(inferiert T)`) wurde verworfen: Die Anzeige hätte den Typguard zeigen müssen, der Checker hätte also anders gerechnet, als Hover und Meldungen sagen.
- **Offen:** Default-Export hängt daran, ob *irgendwo sonst* in der Datei eine Definition steht.
- **Fehlermeldungen:** Sie sprechen vom Quelltext, den der Nutzer geschrieben hat, nicht von Compiler-Interna. `multilineParser should parse until end of row` ist in 7 von 14 invaliden Snippets das Einzige, was der Nutzer sieht — gemeint ist aber `Expected )` oder `assignedValue missing`. Kombinator- und Funktionsnamen sowie Behauptungen über den Compiler sind deshalb in Meldungen verboten.
- **Abwesenheit schreiben:** Das Fehlen eines Werts ist ein eigener Fall, der in der Signatur sichtbar sein muss, nicht geschluckt wird. Kollektionstypen schließen das Leere aus; wer beides zulässt, schreibt `Or([] List(X))` (`Empty` nur, wenn die Eingabe empty sein kann oder die Implementierung selbst empty erzeugt — `slice` ja, `map` nicht).

#### Kosten

Zeichen und Wiederholung (mehrere Argumente brauchen die Klammer, `(a b) ?`); Parser-Aufbau für gute Meldungen — erst großzügig konsumieren, dann prüfen, sonst erzeugt eine strenge Regex nur eine Sammelmeldung; `Or([] List(X))` steht in `core-lib.jul` überall, laut, absichtlich.

---

### 3. Freiheit

Wo der Checker etwas nicht auflösen kann, fällt er zugunsten des Programms aus: Union statt Auswahl, weiter Typ statt enger, kein Fehler statt falscher Fehler. Auf Sprachebene heißt dasselbe Prinzip: Ein semantisch sinnvolles, gültiges Programm wird nicht verboten, nur um eine designmäßige Invariante zu erzwingen.

#### Details

- **Checker-Ebene:** „Nicht entscheidbar" darf nie zu „passt nicht" werden.
- **Sprach-Ebene:** Die Sprache arbeitet *mit* dem Benutzer, nicht gegen ihn — dieselbe Haltung, nur aufs ganze Sprachdesign angewendet statt nur auf den Checker.

#### Beispiele

- **Bedingte Typen:** nicht auflösbarer Typ ⇒ Union aller Zweigergebnisse.
- **Branching-Folding:** nur falten, wenn das Matching entscheidbar ist, sonst Union.
- **Index auf Wert:** `1/2` wird still zu `Any`, weil `dereferenceIndexFromObject` `integerLiteral` nicht kennt und `hasKnownLength` false ist.
- **Branching ohne catchAll:** Exhaustive Pattern Matching wird **nicht erzwungen** — das würde bedingte Ausführung (if-ohne-else) verbieten und zu unsinnigen `() => undefined`-Fallbacks zwingen, wie in Rust, wo der Programmierer gegen die Sprache kämpft statt mit ihr zu arbeiten. Stattdessen gehört `Error` in den Rückgabetyp: ehrlich statt repressiv.

#### Kosten

Verpasste Fehler beim Checker — das ist der bewusste Preis. Auf Sprachebene: keine erzwingbare Exhaustivität; kann später als *optionales* Feature dazukommen, ohne die Semantik zu ändern.

#### Beleg

[TODO](../TODO), Abschnitte zu Constant Folding und bedingten Typen; umgesetzt in `case 'branching'` in [checker.ts](../src/checker.ts).

---

### 4. Einheitlichkeit

Wenn ein neues Konstrukt einen Sonderfall in einer bestehenden Regel braucht, ist zuerst die Regel zu ändern. Zwei Schreibweisen für dasselbe sind ebenso keine Ausnahme, sondern derselbe Fehler: eine Entscheidung, die jeder Leser und Schreiber jedes Mal neu treffen muss.

#### Details

Eine allgemeine Regel mit Ausnahmenliste ist teurer als eine strengere Regel ohne. Sonderfälle einzeln zu reparieren führt zu Code-Wildwuchs. Wo es zwei Schreibweisen für dieselbe Sache gibt, ist eine zu streichen — oder beiden ein eigener Zweck zu geben, sodass es wieder zwei Sachen sind.

#### Beispiele

- **Typen und Länge:** Eine Parameterliste nennt Anforderungen und lässt mehr zu — `f(1 2)` und `f(a = 1 b = 2)` sind derselbe Aufruf, der Aufruf verwirft das Überzählige. Ein Record-Typ und ein Tupeltyp sind geschlossen: Sie haben genau die Felder bzw. die Länge, die sie nennen, und jedes andere Feld ist Empty. Die Zuweisung verwirft nichts, deshalb darf sie nichts übersehen: Aus einem offenen Record-Typ ließe sich ein optionales Feld weglassen, das der Wert in Wirklichkeit trägt (`[a: Integer]` an `[a: Integer b: Or([] Integer)]`, obwohl der Wert `b = §s§` hat). Dasselbe gilt für Feldzugriff, Spread und Intersection, die einen deklarierten Record ohnehin als vollständig behandeln. Bei einem Tupel hängt zudem alles an der Gestalt: Länge, Index und die Elemente, die ein Spread oder `map` sieht. Als offene Anforderung widersprach sich der Tupeltyp: Der Checker machte `List(X)` zur Teilmenge von `[X]`, rechnete mit der Länge aber exakt weiter, sodass eine Union aus `[n]` und einer `List` danach die Länge 1 hatte.
- **Checker-Helfer:** Fünf separate Funktionen (`getElement`, `lastElement`, `length`, `setElement`, `map`), die alle über `Or` verteilen und bei Unbekanntem zurückfallen — war eine Ausnahmenliste. Richtig wäre ein Konstrukt statt fünf Fällen.
- **Klammer-Regel:** rund = Bindungsstelle, eckig = Daten — ausnahmslos.
- **Keine Magie für Typen:** Was für Typen gebraucht wird, wird zuerst als gewöhnlicher Wert bzw. gewöhnliche Funktion versucht, statt einer Ausnahme extra Typ-Syntax zu geben. `Or`, `And`, `Not`, `TypeOf`, `Without` sind normale Funktionen, nicht Syntax. Bedingte Typen sind heute schon ausdrückbar, aber nur als `Or(And(And(TypeOf(a) Integer) …) …)` — unbenutzbar. Erst wenn das unlesbar bleibt, ist die Ausnahme (neue Syntax) gerechtfertigt (Schwelle, an der `:?` gerade steht).
- **Spread:** `x` und `...x` bedeuten Verschiedenes → beide erlaubt, weil es zwei verschiedene Sachen sind, keine Ausnahme.
- **Purity-Pfeile:** Die Argument-Regel für Funktionen höherer Ordnung steckte als Sonderfall in `->` (unbedingt rein, außer bei Funktionsargumenten), während `:>` unbenutzt blieb, obwohl es „unbestimmt, wird über den Kontext aufgelöst" schon bedeutete. Statt der Ausnahme in `->` trägt jetzt `:>` den bedingten Fall (`pureIfArgsPure`) als dritten Auflösungsmechanismus neben Parametertyp und Rumpf-Inferenz — ein Pfeil sagt wieder genau eine Sache (siehe [purity-bedingte-reinheit.md](purity-bedingte-reinheit.md)).
- **Offen:** `() => x` und `Any => x` matchen beide jeden Wert und sind für Typverengung gleichwertig — sind sie zu verbieten oder kommt eines weg?

#### Kosten

Umstellung der gesamten Codebasis (die Klammer-Regel brauchte ein Migrationswerkzeug); Lesbarkeit an der Grenze zur neuen Typ-Syntax; Bequemlichkeit im Einzelfall, Arbeit an Altlasten.

---

### 5. Endzustand

Umstellungskosten sind kein Kriterium. Zu bewerten ist allein, welche Sprache dauerhaft besser zu schreiben und zu erklären ist.

#### Details

- Verbietet: „bleibt so, weil eine Änderung teuer wäre" als Argument.
- Kostet: wiederholte Migrationen fremder Codebasen.
- **Verfallsdatum:** Gilt nur, solange die Sprache in Entwicklung ist — das ist der aktuelle Zustand. Sobald die Sprache als fertig erklärt wird, kippt das Prinzip in sein Gegenteil: Breaking Changes sind dann für immer ausgeschlossen, unabhängig davon, wie gut das bessere Endziel wäre. Die anderen Prinzipien kennen diesen Bruch nicht.

#### Beispiel

Das Infix-Branching mit Auto-Spread hätte alles bleiben können, weil es nichts kostet. Aber nach diesem Prinzip war das egal.

## Wenn Prinzipien kollidieren

Sie tun es regelmäßig. Die bisher praktizierte Rangfolge (daraus ergibt sich die Gewichtung oben):

- **Klarheit schlägt Kürze.** Sichtbarkeit im Quelltext vor weniger Zeichen — der ganze Auto-Spread-Fall.
- **Klarheit schlägt Einheitlichkeit.** Verlangt die Sichtbarkeit eine zweite Schreibweise — `x` und
  `...x` —, ist das kein Verstoß gegen Einheitlichkeit: die beiden bedeuten dann Verschiedenes, und genau
  das ist der Zweck.
- **Freiheit schlägt Schärfe.** Ein verpasster Fehler ist billiger als ein falscher.
- **Freiheit schlägt Lesbarkeit — bis zu einem Punkt.** Erst wenn ein realer Fall im
  bestehenden System ausgeschrieben unlesbar bleibt, ist neue Syntax dran. Das ist die Schwelle,
  an der `:?` gerade steht.
- **Einheitlichkeit schlägt Endzustand.** Kohärenz vor Umstellungskosten, siehe Klammer-Regel.
- **Klarheit schlägt Vertrautheit.** Kein Konstrukt, nur weil andere Sprachen es so schreiben.
- **Pragmatismus schlägt Einheitlichkeit.** Beispiel Editierbarkeit: Eine lokale Änderung soll keine Umformatierung an
  anderer Stelle erzwingen. Beim mehrzeiligen Funktionskopf darf `=>` eine eigene Zeile beginnen,
  auch wenn davor keine umgebrochene Rückgabetypzeile steht. Damit gibt es für einen mehrzeiligen
  Rumpf zwei Schreibweisen (`=>` am Zeilenende oder in eigener Zeile). Die strengere Regel mit
  genau einer Schreibweise hätte verlangt, beim Löschen der Rückgabetypzeile die `=>`-Zeile
  umzuformatieren. Aus demselben Grund darf zwischen Kopf und `=>`-Zeile ein Kommentar stehen,
  damit sich die Rückgabetypzeile auskommentieren lässt. Kosten: die zweite Schreibweise, und eine versehentlich eingerückte
  `=>`-Zeile wird still zum Funktionskopf statt zum Fehler.

## Wie eine Entscheidung getroffen wird

1. **Ist-Zustand am Code beschreiben**, nicht aus der Erinnerung. Beim Auto-Spread im Branching
   stellte sich heraus, dass `isRealObject` etwas anderes prüfte als gemeint war. Dazu gehört,
   die **benachbarten Konstrukte danebenzulegen**: Ob an einem Konstrukt etwas fehlt oder ob dort
   die Regel der Sprache steht, sieht man erst im Vergleich. Bei der Argumentliste sah „zu kurz
   meldet, zu lang nicht" nach einer Lücke aus — bis Dictionary und Parameterliste danebenlagen
   und dasselbe taten.
2. **Die begrenzende Randbedingung vorab benennen**, sonst wird eine Option diskutiert, die es
   nicht gibt.
3. **Optionen ausschreiben, inklusive „alles bleibt"**, alle an demselben Beispielcode.
   Verworfene bleiben mit Begründung stehen.
4. **An echtem Code auszählen** — yugioh (~5800 Zeilen) und [../jul-examples](../../jul-examples).
   Die Zahlen sagen, *was anzufassen ist*, nicht *was sich lohnt* (Prinzip Endzustand).
5. **Performance-Behauptungen messen, nicht schätzen**, vor und nach dem Umbau und am größeren
   Ziel. Aufrufzahlen und Laufzeit sind verschiedene Größen und stehen nicht füreinander ein:
   Der Cache für `resolvePlaceholders` sparte 99 % der Aufrufe und nur 17 % der Zeit — zu wenig
   gegen das Risiko, dass Typen nach dem Erzeugen noch mutiert werden. Das kostet zwei Messläufe
   je Umbau, und niemand ruft sie automatisch auf.
6. **Abhängigkeiten zu offenen Punkten prüfen.** Ein anderer Fix kann die Frage vorwegnehmen: bei
   Auto-Spread hat die fehlende Verengung für Feldpfade fast alle typbezogenen Argumente
   aufgelöst.
7. **Empfehlung mit Begründung**, und benennen, welches Prinzip den Ausschlag gab.

Große Fragen bekommen ein eigenes Dokument neben diesem, kleine bleiben in [TODO](../TODO). Die
Grenze ist praktisch: sobald es Optionen mit Kosten auf beiden Seiten gibt, lohnt das Dokument.
