# Bewegungsanalyse (Kniebeuge, Kreuzheben, Ganganalyse)

Statische Web-App (kein Build, kein Server-Code). Die Pose-Erkennung (Google MediaPipe Pose Landmarker, Apache 2.0)
läuft per WebAssembly/WebGL komplett im Browser auf dem Gerät. Videos verlassen das iPad nicht.

## Funktionen
- Video wählen oder aufnehmen (iPad: „Video wählen“ bietet auch die Kamera an)
- Skelett der kameranahen Körperseite, Knie-, Hüft-, Rumpf- und Schienbeinwinkel pro Bild
- Tabs: Kniebeuge, Kreuzheben (Seite/Front/Hinten) und Ganganalyse (Front/Hinten, Person läuft auf die Kamera zu oder weg: Becken, Rumpf, Knie, Spurbreite, Schritte, Kadenz)
- Ansicht Seite, Front oder Hinten; Übung mit Stange oder Air Squat
- Video zuschneiden (Start/Ende) und Ausschnitt mit Overlay als Clip exportieren
- Mitte des Stangenendes antippen → Stangenweg und Abstand zum Mittelfuß (in % der Unterschenkellänge)
- Wiederholungen automatisch erkennen (tiefster Punkt, Winkel, Tiefe)
- Winkelverlauf als Diagramm (antippen zum Springen), CSV-Export

## Deployment auf Vercel
Ordner als eigenes Projekt deployen, Framework „Other“, kein Build-Command, Output-Verzeichnis = Projektwurzel.
Oder per CLI im Ordner: `npx vercel deploy`.

## Externe Ressourcen (zur Laufzeit geladen)
- `cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0` (JS + WASM)
- `storage.googleapis.com/mediapipe-models/...` (Modelle lite/full/heavy)

## Bekannte Grenzen
- Winkel sind 2D in der Bildebene: Kamera senkrecht zur Seite und auf Hüfthöhe stellen.
- Stange ↔ Mittelfuß ist bei nahen, tiefen Kamerapositionen durch Perspektive verfälscht.
- Hantel-Tracking ist einfaches Template-Matching; bei starker Verdeckung kann es abdriften.

## Offline / Home-Bildschirm
- KI-Laufzeit (MediaPipe Tasks Vision 1.5.0, Apache 2.0, `vendor/mediapipe`) und Pose-Modelle (`models/`, Lite/Full/Heavy) liegen im Repo, Schriften (Lato, Michroma, OFL) in `fonts/`.
- `sw.js` speichert App, Laufzeit, Lite- und Full-Modell beim ersten Öffnen; Heavy beim ersten Benutzen. Danach läuft alles ohne Internet.
- iPad: in Safari öffnen → Teilen → „Zum Home-Bildschirm“.
- Bei Änderungen an `vendor/`, `models/` oder `fonts/` die `VERSION` in `sw.js` erhöhen.

## Weitere Funktionen
- Schnelle Analyse: Video wird abgespielt statt Bild für Bild angesprungen; übersprungene Bilder werden interpoliert („Genau“ = altes Verfahren).
- Bericht (PDF): öffnet eine Druckansicht mit Kennzahlen, Standbildern und Verlauf.
- Aufnehmen: Kamera mit Hilfslinien (Hüfthöhe, Mittellinie, Laufweg) und Neigungsanzeige.
- Ganganalyse: Schrittzeit L/R, Symmetrie-Abweichung, auf dem Laufband Schrittlänge aus Bandgeschwindigkeit × Schrittzeit.
- Sprung: Sprunghöhe aus der Flugzeit (g·t²/8), Bodenkontaktzeit und RSI (Drop Jump, Hops), Kniewinkel (Seite), Knie nach innen und Landungs-Asymmetrie (Front/Hinten), LSI bei einbeinigen Sprüngen. Zeitlupen-Faktor für verlangsamt gespeicherte Videos.
- Varianten mit Richtwerten: High Bar, Low Bar, Frontkniebeuge, Air Squat, Kreuzheben konventionell/Sumo.
- Stangengeschwindigkeit: mittlere und Spitzengeschwindigkeit der Aufwärtsbewegung, Weg, Tempo, Geschwindigkeitsverlust; Maßstab aus der Körpergröße (Unterschenkel ≈ 24,6 % der Körpergröße).
- Knie-zur-Wand-Test: maximaler Schienbeinwinkel bei Ferse am Boden, je Bein, mit Seitenvergleich.
