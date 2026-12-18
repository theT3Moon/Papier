# PAPIER·STUDIO

Studio d'animation papier découpé (cut-out / paper puppetry), **100 % local-first** : aucune dépendance, aucun serveur, aucune étape de build. ES modules + WebGL2 natif, servis tels quels par GitHub Pages et empaquetés en APK par Capacitor.

## Arborescence

```
papier-studio/
├── docs/                          ← racine web (GitHub Pages « /docs » + webDir Capacitor)
│   ├── index.html                 coquille, JSON-LD SoftwareApplication
│   ├── manifest.json              PWA (standalone, icônes maskable)
│   ├── sw.js                      précache intégral, cache-first, révision versionnée
│   ├── .nojekyll
│   ├── css/theme.css              système de thème (obsidienne / os / or, 1 px, dock gaucher)
│   ├── icons/                     svg + png 192/512 + maskable
│   └── src/
│       ├── main.js                état applicatif, boucle de rendu à la demande, raccourcis, projets
│       ├── core/math2d.js         affines 2D, hash déterministes
│       ├── core/db.js             IndexedDB (projects / assets / history)
│       ├── core/project.js        modèle, pistes, évaluation de scène, parallaxe, historique, assets
│       ├── engine/image-processor.js   détourage déterministe (pur, testable sous Node)
│       ├── engine/image-worker.js      exécution hors thread UI
│       ├── engine/rig-engine.js        contour, Delaunay conforme, os, poids thermiques, IK
│       ├── engine/webgl-renderer.js    skinning GPU, multiplan, DoF par LOD, boil, SSAA
│       ├── engine/timeline-app.js      horloge, Performer, Flip, pistes, audio
│       ├── io/{zip,gif-encoder,webm-muxer,mp4-muxer,exporter}.js
│       └── ui/{dom,scan-view,rig-view,stage-view,export-view}.js
├── capacitor.config.json          webDir = docs, scheme https
└── package.json                   dépendances Capacitor uniquement (le web n'en a aucune)
```

## Algorithmes clés

| Étape | Méthode |
|---|---|
| Redressement A4 | Otsu sur luminance réduite → plus grande composante claire → enveloppe convexe → RDP binaire jusqu'à 4 sommets → **affinage des côtés par ACP** sur les points de bord → intersections. Homographie DLT 8×8 (pivot partiel), échantillonnage inverse bilinéaire incrémental, pré-réduction par blocs si facteur ≥ 2. Ratio 1:√2, orientation déduite. |
| Modèle du papier | Moyenne locale **masquée** (pixels papier seulement) sur grille ~160 cellules, comblement par propagation, flou pondéré, 2 passes (Otsu puis 0,84 × fond estimé). Les grands aplats de gouache ne faussent pas le fond (défaut classique de Sauvola). |
| Alpha d'encre | Correction flat-field (pixel / papier local), puis en **HSV corrigé** : assombrissement relatif et saturation. Seuils = bruit papier mesuré (médiane + 3·MAD) + seuil réglable, transition smoothstep → alpha doux, grain du crayon conservé. |
| Découpe | Binaire + retouches (Int8 ±1, persistantes) → fermeture morphologique par **EDT exacte** (Felzenszwalb) → comblement des trous depuis le bord → étiquetage 8-connexe union-find. |
| Calques | Marge papier = EDT de la composante ; bord déchiré = rayon modulé par bruit de valeur 2 octaves + fibres éclaircies ; normalisation des blancs ; translucidité paramétrable. |
| Maillage | Moore-tracing sur alpha dilaté 2 px → RDP → densification → semis hexagonal intérieur → **Bowyer-Watson** → conformité au contour par insertion des milieux des segments manquants (points de Steiner) → rejet par barycentre. Densité = nombre de sommets visé, invariant à l'échelle. |
| Poids | **Diffusion thermique** (Baran & Popović) : (L + H)·w = H·p, laplacien uniforme, H = 1/d², Gauss-Seidel, 4 influences max. Pinceau de poids avec renormalisation. |
| IK 2 os | Loi des cosinus, prise en compte de l'offset réel tête(enfant)/queue(parent), sens de flexion. |
| Skinning | Palette d'affines 2D (2 vec4/os, 64 os) dans le vertex shader, attributs `uvec4` d'indices. |
| Parallaxe | Par plan : `S = zoom·F/(F + z − dolly)`, F = 20 ; affine unique par élément calculée sur CPU. |
| Profondeur de champ | Biais de LOD sur textures mipmappées (un calque plat flouté = sa texture floutée), coût nul. |
| Paper boil | Déplacement UV par bruit de valeur + jitter de remise en place, graine renouvelée à 8/12 i/s, amplitude en pixels du cadre. |
| Performer | Override live par canal touché, échantillonnage à chaque image franchie, lissage gaussien σ = 1, réduction RDP (temps, valeur) par tolérance de canal, clés linéaires sur l'intervalle capturé. |
| Export | Rendu déterministe à l'index d'image, SSAA ×2/×4 par blits LINEAR successifs, **WebCodecs** (H.264 Constrained Baseline / VP9) + audio AAC/Opus mixé hors ligne, muxers MP4 faststart et WebM (Cues) maison ; GIF median cut + Floyd-Steinberg/Bayer + LZW ; ZIP store/deflate natif. Repli MediaRecorder `requestFrame()` sans WebCodecs. |
| Undo | Instantanés JSON du document léger, assets immuables adressés par id partagés entre instantanés, pile persistée en IndexedDB, GC des assets orphelins. |

## Déploiement GitHub Pages

```bash
cd papier-studio
git init -b main
git add .
git commit -m "PAPIER·STUDIO 1.0.0"
gh repo create papier-studio --public --source=. --push
gh api -X POST repos/{owner}/papier-studio/pages -f "source[branch]=main" -f "source[path]=/docs"
```

Sans `gh` : pousser sur GitHub, puis **Settings › Pages › Deploy from a branch › main › /docs**.
URL : `https://<utilisateur>.github.io/papier-studio/`. Tous les chemins sont relatifs : le sous-dossier du dépôt est géré.
À chaque mise en production, incrémenter `VERSION` dans `docs/sw.js` (sinon les clients gardent l'ancienne coquille).

Test local (HTTPS non requis sur localhost) : `npx --yes http-server docs -p 8080 -c-1`.

## APK Android (Capacitor 7)

Prérequis : Node ≥ 20, JDK 21, Android SDK (Android Studio).

```bash
cd papier-studio
npm install
npx cap add android
npx cap sync android
cd android && ./gradlew assembleDebug
# → android/app/build/outputs/apk/debug/app-debug.apk
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Release signée :

```bash
keytool -genkey -v -keystore papier.keystore -alias papier -keyalg RSA -keysize 2048 -validity 10000
cd android && ./gradlew assembleRelease
$ANDROID_HOME/build-tools/35.0.0/zipalign -v -p 4 app/build/outputs/apk/release/app-release-unsigned.apk app-release-aligned.apk
$ANDROID_HOME/build-tools/35.0.0/apksigner sign --ks ../papier.keystore --out papier-studio.apk app-release-aligned.apk
```

Dans l'APK, les exports passent par les plugins natifs `Filesystem` (Documents/PapierStudio) puis `Share` — la WebView Android ignore l'attribut `download`. Le service worker est désactivé dans Capacitor (les fichiers sont déjà embarqués).

## Raccourcis

`Espace` lecture · `←/→` image · `,` `.` Flip clé précédente/suivante · `K` clé · `Suppr` supprimer clé · `R` Performer · `O` pelure · `F` plein écran · `1–4` ateliers · `Ctrl+Z / Ctrl+Shift+Z`.

## Compatibilité

WebGL2 requis. MP4 : WebCodecs H.264 (Chrome/Edge 94+, Safari 17+, Firefox 130+ desktop). WebM : WebCodecs VP9 ou repli MediaRecorder. GIF, PNG, projet : partout.
