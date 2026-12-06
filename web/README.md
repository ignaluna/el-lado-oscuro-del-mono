# La web de lanzamiento — el ascensor

Página estática de **El Lado Oscuro del Mono**: el vacío con agua, el ascensor como en la portada, la cuenta regresiva
con el registro, los nueve pisos del disco con sus desafíos y su libro, Pequeño Primate en los subsuelos con los
reproductores oficiales de YouTube y su nivel de exploración. Todo suena por YouTube y nadie elige dónde escuchar: Spotify
está escondido con `PLATFORMS` (ver más abajo). La galería (piso 10) está escondida con
`GALLERY.enabled = false` hasta que esté lista para abrirse. El recorrido, piso por piso, está
en [RECORRIDO.md](RECORRIDO.md). No necesita servidor: es un solo `index.html` con todo adentro (Three.js se carga de un
CDN).

Es independiente de la app del resto del repo (Railway): no comparte código ni dependencias, salvo Playwright para
las pruebas.

## Cómo está armada

- `src/` — las partes de la página, en orden. `00-base.html` tiene el HTML, el CSS y la configuración: `tracks`,
  `ALBUMS`, `COVER_ELEMENTS`, `BOOK`, `GALLERY`, `LEVEL`, `RELEASE_AT`, `LEAD_ENDPOINT`, `PRIVACY_URL`. Los textos del
  libro están en `05-book-text.js` (se generan con `tools/book-text.cjs`, no se editan a mano) y cada desafío en
  `58-trial-<piso>-<id>.js`.
- `assets/` — las fotos de la galería (`galeria/`; se publican aunque la galería esté escondida) y, cuando existan, las tapas de Luján (`portadas/`).
- `tools/build.cjs` — junta `src/` y escribe:
  - `dist/`: la web para publicar (`index.html`, `portada.jpg` para la vista previa al compartir, `favicon.svg`,
    `_headers` con los encabezados que necesitan los reproductores y `_redirects`, que sirve la misma página en
    `/amigxs`). Hay que subir los cinco juntos: `_headers` lleva el hash del script de ese `index.html`.
  - `artifact/index.html`: la versión para claude.ai (ahí los reproductores son enlaces).
  - Con `--release` (solo `main`) agrega el seguimiento de visitas de Metricool: carga
    `tracker.metricool.com/resources/be.js` después del evento `load`, cuando el navegador está libre
    (`requestIdleCallback`), y suma `https://tracker.metricool.com` a `script-src`, `img-src` (la visita se registra
    con un píxel) y `connect-src`. Las vistas previas y el Artifact no lo llevan.
- `tools/check.cjs` — pruebas de punta a punta en el navegador (escenarios `smoke`, `cabin`, `mini`, `trials`,
  `book`, `basements`, `level`, `roam`, `integrations`, `tracker`, …). `--dist` las corre sobre `dist/` con sus encabezados; `--url` sobre el sitio publicado.
  Metricool nunca cuenta una prueba como visita: sus pedidos se responden en local. `tracker` verifica que solo el
  build `--release` lo cargue, después de `load`, sin violar la CSP (`--scenario tracker --dist`).
- Celulares: `renderTier()` (`src/20-r3d-core.js`) elige el nivel `lite` (sin suavizado, 30 cuadros por segundo, espejo
  del agua a un cuarto y 40 % de las partículas) cuando el puntero es táctil, el ahorro de datos está activo o el equipo
  declara 4 GB o menos de memoria o 4 núcleos o menos. El botón DEV muestra el nivel y `window.__eldom.state().tier` lo
  expone. En un celular en vertical el reproductor de los mundos se abre minimizado (si la persona lo amplía, se respeta
  en el resto de la visita).
- **Entrada anticipada (`/amigxs`, `FRIENDS`).** El link del mail para quienes se anotaron es la dirección del sitio más
  `/amigxs`, sin login. Les pedimos dos cosas: que lo recorran antes que nadie y que nos avisen lo que se rompe. Abre con
  la dedicatoria (`FRIENDS` en `src/00-base.html`: el texto es un borrador, se cambia ahí) y dos botones: el principal,
  «ENTRAR AL ELEVADOR», corta lo que suene, vuelve a la dirección del sitio y entra a la cabina; «ESCUCHAR EL DISCO» abre
  el reproductor oficial en la primera canción y suena con ese toque, con la lista de las nueve en el orden de los pisos
  (sigue la que suena y salta a cualquiera). El celular que abrió el link queda con el edificio abierto antes de
  `RELEASE_AT` (`localStorage` `eldom.amigxs`); para el resto la cuenta regresiva no cambia. Netlify la sirve con
  `_redirects` y `X-Robots-Tag: noindex`. Se prueba con `--scenario amigxs --viewport mobile` (`--dist`, o `--url` sobre
  una vista previa): una sesión nueva abre el link, toca el botón sin tocar el reproductor y verifica que suene «En una».
- **«ALGO SE ROMPIÓ» (`src/59-report.js`).** Solo en los celulares que entraron por `/amigxs`: un botón arriba a la
  derecha abre una placa con una línea opcional («qué pasó») y un contacto opcional («cómo te avisamos cuando esté
  arreglado»). Solos van dónde estaba la persona (pantalla, piso, sala), qué sonaba, el dispositivo y la escena. Los
  errores que la página no maneja se mandan solos (cada uno una vez, hasta cinco por visita). Todo llega a la hoja
  **Reportes** de la misma planilla de los registros (`LEAD_ENDPOINT`, ver [LEEME.md](tools/leads/LEEME.md)); si no sale,
  queda guardado en el celular y se manda en la próxima visita. La prueba `amigxs` manda uno de cada tipo a la planilla
  simulada (el `Code.gs` real).
- `tools/preflight.cjs` — verifica los ids de YouTube (y los de Spotify solo si `PLATFORMS` lo incluye) y, con `--site`, el sitio publicado.
- **YouTube solamente (`PLATFORMS`).** En `src/00-base.html`, `const PLATFORMS = ['youtube']` decide dónde se puede escuchar. Con una sola plataforma no se pregunta nada («¿POR DÓNDE QUERÉS VIAJAR?» en el ascensor, «¿DÓNDE QUERÉS ESCUCHAR?» en «Mientras esperás», la pregunta de la invitación): se va directo a YouTube y no aparece ningún texto ni control de Spotify (aviso «SPOTIFY SIN SESIÓN», inicio de sesión, «abrir en Spotify», enlaces al álbum, filas de Spotify en «Probar reproductores»). Un `'spotify'` guardado de visitas anteriores se ignora. Se escondió el 2026-11-21 porque iniciar sesión dentro del embed era demasiado complicado. El código de Spotify sigue intacto: agregar `'spotify'` a `PLATFORMS` y recompilar devuelve la elección. `tools/check.cjs` y `tools/preflight.cjs` leen ese valor y, mientras Spotify está escondido, saltean sus escenarios y filas con un aviso en el log (`SKIPPED …`). Una canción sin id de YouTube muestra «El audio llega con el disco» (nunca un reproductor de Spotify).
- `tools/leads/` — la planilla de Google donde caen los registros: el programa (`Code.gs`), sus pruebas y cómo
  armarla ([LEEME.md](tools/leads/LEEME.md)).
- `odd/tasks/` — el registro de cada etapa: qué se hizo, por qué y cómo se verificó.

## Cambiar algo

1. Rama nueva desde `main` y editá `src/`.
2. Armá y probá (desde la raíz del repo, con `npm install` hecho):

   ```bash
   node web/tools/build.cjs
   node web/tools/check.cjs --scenario smoke,cabin,mini --viewport both
   ```

3. Abrí el PR a `main`. Netlify arma una vista previa con el botón DEV y deja el enlace en el PR.
4. Al mergear, Netlify publica la web final, sin el botón DEV.

## Publicación (Netlify)

`netlify.toml`, en la raíz del repo, le dice a Netlify que arme solo `web/`:

- `main` → `node tools/build.cjs --release --site $URL` (la dirección del sitio).
- Vista previa de cada PR → `node tools/build.cjs --site $DEPLOY_PRIME_URL` (las invitaciones y la imagen para
  compartir apuntan a la vista previa).
- Si en un cambio no se tocó nada de `web/`, Netlify no vuelve a armar la web.

Conectarlo, una sola vez: en Netlify, *Add new site → Import an existing project → GitHub* y elegir este repo; la
configuración se lee de `netlify.toml`. Un sitio subido antes arrastrando la carpeta se puede vincular al repo desde
*Site configuration → Build & deploy → Link repository* y conserva su dirección.

Sin Netlify, `node web/tools/build.cjs --release --site https://DIRECCION` deja en `web/dist/` los archivos
para cualquier hosting estático (Cloudflare Pages también lee `_headers`; en otro hosting hay que cargar esos mismos
encabezados).

Después de publicar, verificar el sitio real:

```bash
node web/tools/preflight.cjs --site https://DIRECCION
node web/tools/check.cjs --scenario selftest,integrations,failures,level --viewport both --url https://DIRECCION
```

En el celular: botón DEV → «Probar reproductores» (en la versión `--release` el botón no se ve: abrir la dirección
con `#dev` al final).

## Antes del lanzamiento

- Registros: `LEAD_ENDPOINT` apunta a la planilla de la banda ([tools/leads/LEEME.md](tools/leads/LEEME.md)). Las
  pruebas nunca escriben en ella, salvo el escenario `leadslive` con `--real-leads`.
- El audio de *El Lado Oscuro del Mono* todavía no está: sus pisos muestran «El audio llega con el disco». Completar
  los ids reales en `tracks` (ver [RECORRIDO.md](RECORRIDO.md)), revisar `RELEASE_AT` (provisoria) y `PRIVACY_URL`.
- Las tapas de Luján: `assets/portadas/` + `COVER_ELEMENTS[].art`.
- Los textos provisorios están listados en cada documento de `odd/tasks/`.
