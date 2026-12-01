# Rechnen mit Datum: UTC oder Temporal-Modell

Offene Entscheidung, nichts gebaut.

## Ausgangslage

`addDate` ([core-lib.jul](../../src/runtime/core-lib.jul)) zerlegt einen `Date` mit den lokalen
Gettern (`getFullYear`, `getHours`, …) und setzt ihn mit `new Date(jahr, monat, …)` wieder zusammen,
beides in der Zeitzone des Rechners. Derselbe Zeitpunkt ergibt deshalb je nach Rechner einen
anderen Zeitpunkt:

- `addDate(date days = 1)` mit `2026-03-28T11:00Z`: in UTC `2026-03-29T11:00Z` (24 Stunden), in
  Berlin `2026-03-29T10:00Z` (23 Stunden, Umstellung auf Sommerzeit).
- `addDate(date months = 1)` mit `2026-01-31T23:30Z`: in UTC `2026-03-03T23:30Z`, in Berlin
  `2026-02-28T23:30Z`, weil dort lokal schon der 1.2. ist.

Deshalb ist `addDate` als unrein deklariert (`~>`), es wird also nicht gefaltet.

Unabhängig von der Zeitzone laufen Monate und Jahre über: Der 31.1. plus ein Monat ergibt den
31.2., den `new Date` zum 3.3. macht. Der 29.2.2028 plus ein Jahr ergibt den 1.3.2029. Zweimal ein
Monat ist damit nicht dasselbe wie einmal zwei Monate.

`addDate` wird bisher nirgends benutzt (yugioh, `jul-examples`, Homepage). Benutzt werden nur
`currentDate` und `toIsoDateText`, beide sind nicht betroffen: `currentDate` ist ohnehin `~>`,
`toISOString` rechnet immer in UTC.

## Möglichkeit 1: in UTC rechnen

`getUTC…`-Getter und `new Date(Date.UTC(…))`.

- Kleine Änderung, danach ist `addDate` rein und darf wieder `->` sein.
- Kalenderteile werden in UTC gerechnet. „Morgen zur selben Uhrzeit“ ist über eine
  Zeitumstellung aus lokaler Sicht eine Stunde daneben.

## Möglichkeit 2: Zeitpunkt und Kalenderdatum trennen (Modell von Temporal, java.time)

- `Instant`, ein absoluter Zeitpunkt: Darauf addiert man nur feste Einheiten (Stunden bis
  Millisekunden). Das ist rein.
- `PlainDate`/`PlainDateTime`, ein Kalenderdatum ohne Zone: Darauf addiert man Tage, Monate,
  Jahre. Das ist rein.
- Erst die Umrechnung zwischen beiden braucht eine Zone: unrein mit der Zone des Rechners, oder
  mit der Zone als Parameter. Rein ist auch das nur bis auf die Zeitzonen-Regeln der ICU-Daten, die
  mit der Node-Version wechseln.

Mehr Arbeit, neue Typen. Die Frage „Tage oder Stunden über eine Zeitumstellung?“ stellt sich dann
nicht mehr. `Temporal` gibt es in Node 24 noch nicht, eine Umsetzung müsste Zonen über
`Intl.DateTimeFormat` rechnen oder auf `Temporal` warten.

## In beiden Fällen

- Monate und Jahre auf den Monatsletzten begrenzen statt überlaufen zu lassen (31.1. plus ein
  Monat ergibt den 28.2.), wie `Temporal` und `java.time`. Tage und kleinere Einheiten laufen
  weiter über.
- `runtime.ts` enthält eine zweite Implementierung `addDate`, die die core-lib nicht benutzt (sie
  bindet ihre eigene über `native` ein). Nur `runtime.test.ts` testet sie. Beim Umbau eine der
  beiden entfernen.
