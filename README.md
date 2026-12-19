# Floutons

Masquage des visages dans les vidéos, entièrement dans le navigateur. Aucun fichier vidéo n’est envoyé à un serveur.

## Hébergement Cloudflare Pages

- Branche de production : `main`
- Framework : aucun
- Commande de build : laisser vide
- Dossier de sortie : `dist`
- Domaine : `floutons.com`

## Développement local

`python -m http.server 8765 --directory dist`

Ouvrir http://localhost:8765 dans Chrome ou Edge récent.

## Langues et indexation

Français : `dist/index.html`. Anglais : `dist/en/index.html`. Les guides sur les vidéos de manifestation sont dans `dist/flouter-visages-manifestation/` et `dist/en/blur-faces-protest-video/`. Les deux pages d’accueil partagent les mêmes scripts ; les textes affichés par les scripts sont dans `dist/messages.js`. Toute modification d’une page doit être reportée dans l’autre, puis `lastmod` mis à jour dans `dist/sitemap.xml`.

`dist/404.html` fait répondre 404 aux adresses inconnues. `dist/_headers` retire `floutons.pages.dev` des moteurs de recherche. Le fichier `dist/<clé>.txt` sert à signaler les changements à Bing et aux autres moteurs compatibles IndexNow.

## Tests

`node --test tests/*.test.mjs`

## Fonctionnement

CenterFace via ONNX Runtime détecte les visages. L’export se fait en deux passes : `dist/analysis.js` détecte les visages sur chaque image (une sur deux sur téléphone) et les suit avec le mouvement de la caméra ; une détection faible prolonge un visage déjà reconnu nettement, puis la vidéo est masquée et réencodée. Les masques commencent 0,5 s avant la première détection, durent 0,8 s après la dernière et comblent les pertes de 2 s au plus. Chaque masque prend la plus grande taille du visage vue à 0,5 s près. Les corrections manuelles peuvent suivre plusieurs positions dans le temps. Mediabunny traite chaque image à l’export puis conserve les timestamps et la cadence de la source. Le son est conservé par défaut et peut être retiré ; la résolution d’origine est proposée par défaut.

Limites : 3 minutes et 200 Mo. Vérifier la vidéo exportée avant de la partager : la détection automatique peut manquer des visages. Les dépendances, le modèle et leurs licences sont dans `dist/assets`; voir `dist/licenses.txt`.
