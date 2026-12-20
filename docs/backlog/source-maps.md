# Source Maps: spätere Stufen

Heute bildet die Map des Bundles jedes Statement auf seinen Anfang in der `.jul`-Datei ab (siehe
„Source Maps auf Statement-Ebene über Marker“ in [entscheidungen.md](../entscheidungen.md)). Hier
stehen Ausbaustufen ohne Entscheidung.

## Stream-Testquellen und Stream-Inspektor

Streams sind push-basiert und synchron, eine Quelle, die aus einer Liste pusht, und ein Sammler, der
die Emissionen als Liste liefert, reichen für deterministische Tests (Marble Testing wie beim
`TestScheduler` von RxJS). Glitch-Freiheit lässt sich so direkt prüfen: `combine$` über zwei `map$`
derselben Quelle emittiert pro Push einmal. Für `interval$` braucht es zusätzlich virtuelle Zeit (steht
schon im TODO unter „tests“).

Darauf aufbauend ein Stream-Inspektor: Ein Aufzeichnungsmodus in `StreamClass.push`
([runtime.ts](../../src/runtime/runtime.ts)) schreibt jeden Push mit Stream-Name, `processId` und Wert als
Zeitleiste. Der Emitter müsste dafür bei `name$ = …` den Namen der Definition mitgeben, Streams sind
heute anonym. Zeichnet man nur die Pushes in Quellen auf, lässt sich eine Session als Stream-Test mit
festen Listen exportieren. Dieselbe Mechanik wie die Testquellen.

Time Travel wie in Elm (`elm make --debug`: alle Messages als Liste, Klick springt Model und
Oberfläche auf diesen Stand) wäre der nächste Schritt: den Graphen neu aufbauen und die
aufgezeichneten Quell-Pushes bis zum Stand N erneut abspielen. Verlässlich wird das erst, wenn beim
erneuten Abspielen keine Effekte doppelt feuern, also Callbacks mit Effekten von reinen
unterschieden werden. Die Purity-Pfeile ([pure-functions.md](pure-functions.md)) sind dafür die
Grundlage. Weitere offene Punkte: unreine Werte außerhalb von Streams (`currentDate`, Zufall) mit
aufzeichnen, dynamisch erzeugte Quellen in `flatSwitchMap$` beim erneuten Abspielen wieder
zuordnen.

## Mapping auf Ausdrucksebene

Marker zusätzlich in `expressionToJs` für Aufrufe, Referenzen und Literale setzen. Das bringt
Spalten-Breakpoints und genaue Fehlerstellen in verschachtelten Aufrufen. Bewusst zuordnen muss man
dabei synthetisierten Code (`branchDispatchToJs`, `namedArgumentsToDirectCallJs`, die Arrow-Hülle um
ein nicht triviales Branching-Argument). Erst angehen, wenn Breakpoints pro Zeile im Alltag zu grob
sind.

## Werte im Debugger in JUL-Schreibweise

js-debug erlaubt über `customDescriptionGenerator` eine eigene Darstellung der Werte im
Variablenfenster. Damit könnten bigint ohne `n`, Fraction, Streams (mit `lastValue`) und Funktionen
(mit Typ) wie in JUL erscheinen, etwa über die `typeToString` der Runtime.
