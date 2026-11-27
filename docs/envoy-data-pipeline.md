---
title: Pipeline de donnees Envoy
description: Recuperation des donnees Envoy, calculs internes, capteur general optionnel, mode haute frequence.
sidebar_position: 10
---

# Pipeline de donnees Envoy

Ce document decrit le flux complet de donnees dans ce projet:

- authentification Enphase
- appels HTTP a la passerelle Envoy
- normalisation et calculs
- capteur general externe optionnel (MQTT), en remplacement du CT net-consumption
- publication MQTT en mode normal et mode haute frequence

## 1. Vue d ensemble

Le service principal lance deux boucles:

- boucle full: lecture complete + calculs + publication retained
- boucle raw (optionnelle): lecture puissance instantanee + publication rapide non retained

```mermaid
flowchart TD
	A[Config YAML] --> B[EnvoyApi]
	B --> C[Endpoints Envoy]
	C --> D[getAllEnvoyData: normalisation interne brute]
	D --> E[deriveEnvoyFields: point reseau + champs derives]
	E --> F[Calcul valeurs journalieres]
	F --> G[Publish MQTT data]
	C --> D2[getRawData: champs wNow uniquement]
	D2 --> H[publishRawLoop: Publish MQTT raw]
	I[Capteur general optionnel: topic + LWT] --> E
	I --> H
```

`EnvoyApi.getAllEnvoyData()` ne fait que la normalisation brute (renommage de champs, aucun calcul croise). Tous les champs derives (to_grid, from_grid, eco, conso_all, conso_net) sont calcules en un seul passage par `deriveEnvoyFields()` (src/envoyDerivedFields.js), a partir d'un **point reseau** unique (voir 6):

- **par defaut**: le CT `net-consumption` de l'Envoy — les deux sondes du boitier (production + net-consumption) suffisent a tout calculer;
- **en option**: un capteur general externe (`sensors.general_meter`), qui remplace alors entierement ce CT.

La boucle raw n'utilise ni `getAllEnvoyData()` ni `deriveEnvoyFields()`: elle appelle `EnvoyApi.getRawData()` puis applique dans `publishRawLoop()` la meme identite `conso_all = prod + net`, avec la meme source de point reseau (voir 7 et 8.3).

## 2. Authentification et securite

Le projet utilise un token bearer Enphase pour les endpoints Envoy.

Sequence:

1. POST https://enlighten.enphaseenergy.com/login/login.json
2. POST https://entrez.enphaseenergy.com/tokens
3. GET /auth/check_jwt sur l Envoy local
4. Reauth automatique si 401

Points importants:

- echeance locale du token = `exp` du JWT Entrez moins `EnvoyApi.TOKEN_REFRESH_MARGIN_MS` (1h, ou mi-vie si le token est plus court); repli sur 12h (`TOKEN_FALLBACK_TTL_MS`) si le JWT n'est pas decodable
- expiration "douce": a l'echeance, `ensureAuthenticated()` tente un renouvellement, mais si celui-ci echoue (cloud injoignable, backoff) et qu'un token existe, les lectures continuent avec l'ancien token. Le nouveau token n'est installe qu'apres validation `check_jwt` (un echec en cours de route laisse l'ancien intact). Un 401 de l'Envoy efface le token rejete: il ne sert plus de repli et l'erreur de backoff est alors propagee
- les erreurs d'auth sont annotees avec l'etape en cause (`step`: `login_enlighten`, `token_entrez`, `check_jwt_envoy`) et la cause reseau undici (`causeCode`/`cause`, ex. `ENOTFOUND`, `UND_ERR_CONNECT_TIMEOUT`) au lieu du seul `fetch failed` (`describeError()`, src/utils.js) — idem pour les warnings `erreur lecture raw/full Envoy`
- timeout cloud: max(8000ms, timeout local)
- timeout local Envoy: config http.timeout_ms
- option insecure TLS possible (certificat auto-signe)
- les requetes Envoy independantes (meters/readings, consumption, production v1) sont lancees en parallele (`Promise.all`) plutot que sequentiellement — voir 3.x. `ensureAuthenticated()` (src/envoyApi.js:67) garantit qu'une seule authentification est en vol a la fois meme si plusieurs requetes paralleles detectent un token invalide simultanement (single-flight): les appels concurrents attendent la meme promesse au lieu de relancer chacun un login.
- `ensureAuthenticated()` applique aussi un backoff exponentiel plafonné (`EnvoyApi.AUTH_BACKOFF_BASE_MS` 30s → `AUTH_BACKOFF_MAX_MS` 30min) sur les echecs de login consecutifs: pendant la fenetre de backoff, toute tentative echoue immediatement en local (aucun appel reseau) au lieu de retenter un login vers Enphase. Sans ca, un identifiant revoque ou une panne cloud ferait retenter un login a chaque cycle — jusqu'a plusieurs fois par seconde en mode haute frequence. Un succes reinitialise le compteur d'echecs et le backoff.
- l'Envoy est un device embarqué qui pourrait ne pas gerer 3 requetes concurrentes aussi bien qu'un serveur classique (traitement interne serialisé, timeouts). `getMetersReadings()`, `getRawData()` et `getAllEnvoyData()` logguent chacun leur duree totale en `debug` (`"... terminé (parallèle)"`, avec `durationMs`) — a surveiller en conditions reelles (`LOG_LEVEL=debug`) pour confirmer que le parallelisme aide reellement et ne provoque pas de timeouts/erreurs qui n'existaient pas avant.

Reference code:

- src/envoyApi.js:1

## 3. Endpoints utilises et formats de retour

### 3.1 GET /ivp/meters

But: recuperer la liste des compteurs et associer eid -> type de mesure.

Le code filtre sur:

- production
- net-consumption

Exemple de retour (simplifie):

```json
[
	{ "eid": 704643328, "measurementType": "production" },
	{ "eid": 704643584, "measurementType": "net-consumption" }
]
```

Resultat interne:

```json
{
	"704643328": "production",
	"704643584": "net-consumption"
}
```

Ce mapping est mis en cache en memoire avec un TTL (`EnvoyApi.METERS_INFO_CACHE_TTL_MS`, 6h par defaut) plutot que cache indefiniment: si l'Envoy reassigne un jour ses eids (firmware, ajout/retrait d'une pince), le service se corrige tout seul en quelques heures sans necessiter de redemarrage manuel. `clearCache()` permet aussi de forcer un rafraichissement immediat. Le TTL evite de resolliciter l'Envoy a chaque cycle (l'appel `/ivp/meters` reste rare), important pour la boucle haute frequence.

Reference code:

- src/envoyApi.js:294 (getMetersInfo)

### 3.2 GET /ivp/meters/readings

But: recuperer les mesures instantanees et cumulees de chaque compteur.

Exemple de retour Envoy (simplifie):

```json
[
	{
		"eid": 704643328,
		"instantaneousDemand": 1260,
		"voltage": 236.2,
		"current": 5.4,
		"pwrFactor": 0.98,
		"actEnergyDlvd": 5581234
	},
	{
		"eid": 704643584,
		"instantaneousDemand": -420,
		"voltage": 235.8,
		"current": -1.8,
		"pwrFactor": -0.94,
		"actEnergyRcvd": 2334455,
		"actEnergyDlvd": 1234567
	}
]
```

Resultat interne apres mapping par role:

```json
{
	"production": { "...": "..." },
	"net-consumption": { "...": "..." }
}
```

Reference code:

- src/envoyApi.js:319 (getMetersReadings)

### 3.3 GET /ivp/meters/reports/consumption

But: recuperer les cumuls de consommation (total/net).

Exemple de retour Envoy (simplifie):

```json
[
	{
		"reportType": "total-consumption",
		"cumulative": {
			"currW": 1860,
			"rmsCurrent": 8.2,
			"rmsVoltage": 236.0,
			"whDlvdCum": 9123456
		}
	},
	{
		"reportType": "net-consumption",
		"cumulative": {
			"whDlvdCum": 6789012
		}
	}
]
```

Resultat interne:

```json
{
	"total-consumption": { "currW": 1860, "rmsCurrent": 8.2, "rmsVoltage": 236.0, "whDlvdCum": 9123456 },
	"net-consumption": { "whDlvdCum": 6789012 }
}
```

Reference code:

- src/envoyApi.js:343 (getConsumptionReports)

### 3.4 GET /api/v1/production

But: recuperer notamment wattHoursToday.

Exemple de retour utile:

```json
{
	"wattHoursToday": 12450
}
```

Reference code:

- src/envoyApi.js:360 (getProductionV1)

### 3.5 Glossaire des champs bruts (API Envoy)

Definitions telles que documentees par l'API Envoy (endpoints ci-dessus), avant tout renommage/calcul par le programme:

- **eid**: identifiant unique d'un compteur (CT) cote Envoy. Sert a associer une lecture de `/ivp/meters/readings` a son role via le mapping `eid -> measurementType` recupere sur `/ivp/meters`.
- **measurementType**: role d'un compteur retourne par `/ivp/meters` (`production`, `net-consumption`, `total-consumption`, ...). Le programme ne retient que `production` et `net-consumption` pour `/ivp/meters/readings` (voir 3.1).
- **reportType**: equivalent de `measurementType` mais pour `/ivp/meters/reports/consumption` (`total-consumption` ou `net-consumption`).
- **instantaneousDemand**: puissance instantanee mesuree par le compteur (W). Pour le compteur bidirectionnel `net-consumption`: negative quand le foyer exporte plus qu'il n'importe a l'instant T, positive quand il importe net.
- **voltage** / **current** / **pwrFactor**: tension (V), courant (A) et facteur de puissance instantanes mesures par le compteur, sur `/ivp/meters/readings`.
- **actEnergyDlvd** ("The active energy delivered on this channel"): energie active cumulee **delivree** par ce canal depuis la mise en service. Sur le compteur `production`: production totale (lifetime), point de vue des panneaux — sans ambiguite. Sur le compteur `net-consumption`, ces deux champs sont definis du point de vue du **reseau** (pas de la maison): `actEnergyDlvd` = energie delivree **par le reseau** (donc **import**). Confirme empiriquement (voir 9.4): valeur proche de l'"Importe" lifetime affiche par Enlighten.
- **actEnergyRcvd** ("The active energy received on this channel"): sur le compteur `net-consumption`, energie **recue par le reseau** (donc **export**). Confirme empiriquement: valeur proche de l'"Exporte" lifetime affiche par Enlighten. Attention, ce n'est pas le sens intuitif "recu/delivre par la maison" — c'est bien le reseau qui est le sujet de ces deux verbes ici.
- **currW** / **rmsCurrent** / **rmsVoltage**: puissance instantanee (W) et valeurs RMS de courant/tension, retournees par `/ivp/meters/reports/consumption` (endpoint distinct de `/ivp/meters/readings`, dedie aux rapports de consommation).
- **whDlvdCum**: cumul d'energie "delivree" (Wh) tel que retourne par `/ivp/meters/reports/consumption`. Pour `total-consumption`: consommation totale du foyer (tous circuits vus par l'Envoy). Pour `net-consumption`: solde net cumule, qui peut **monter et descendre** selon la balance production/consommation du moment (voir 6.3 et 9).
- **wattHoursToday**: energie produite depuis minuit (Wh) telle que calculee par l'Envoy lui-meme, sur `/api/v1/production`. Republiee telle quelle en `prod/wattHoursToday`, non utilisee pour le calcul interne de `*_today` (voir 5.2, qui recalcule sa propre valeur depuis les references `_00h`).

## 4. Objets de sortie internes

### 4.1 Sortie getRawData

Objet compact pour la boucle haute frequence:

```json
{
	"conso_all_wNow": 1860,
	"conso_net_wNow": -420,
	"prod_wNow": 1260,
	"timestamp": 1720000000
}
```

Reference code:

- src/envoyApi.js:365 (getRawData)

**Champ additionnel non present dans getRawData()**: `publishRawLoop` (src/mqttService.js:436) ajoute un 5e champ, `conso_net_energy_flow`, avant publication — il ne vient pas de l'Envoy mais du dernier `energy_flow` connu du capteur general (`this.generalMeter.state.energyFlow`, voir 8.3). Il n'apparait qu'une fois qu'au moins un message du capteur general a ete recu; absent avant ca.

### 4.2 Sortie getAllEnvoyData

Objet brut normalise pour la boucle principale (renommage de champs uniquement, aucun calcul croise):

- puissances instantanees telles que renvoyees par l'Envoy
- tensions/courants/facteur de puissance
- compteurs lifetime Wh
- timestamp et timestamp_text

Aucun champ kWh n'est produit ici (ni nulle part ailleurs dans le pipeline, voir 6.3 "Champs kWh"): seul le Wh est calcule/publie, le kWh n'existant qu'a l'affichage Home Assistant.

Exemples de champs produits:

- prod/wNow
- conso_net/wNow
- conso_all/wNow
- prod/whLifetime
- conso_net/whLifetime
- conso_all/whLifetime

Note: `grid/wNow`, `grid/wNow_binary`, `eco/wNow` et `conso_net/current` ne font plus partie de cette sortie brute — ils sont calcules par `deriveEnvoyFields()` (voir 4.3), en un seul passage, a partir de cet objet.

Reference code:

- src/envoyApi.js:385

### 4.3 Sortie deriveEnvoyFields

Fonction pure (src/envoyDerivedFields.js) qui prend l'objet brut de `getAllEnvoyData()` plus les entrees du capteur general (`getExternalInputs()`, voir 6) et renvoie l'objet final publie, en un seul passage de calcul:

- champs bruts recopies tels quels (prod, `conso_all/rmsCurrent`, etc.);
- point reseau resolu depuis la source active: puissance nette, courant, sens du flux, index import/export;
- `to_grid`/`from_grid`/`eco`/`conso_all` (wNow) et `to_grid`/`eco`/`conso_all`/`conso_net` (whLifetime) calcules avec les memes formules quelle que soit la source (voir 5.1);
- champs internes `_envoyNetImportWh` / `_envoyNetExportWh` (index du CT net-consumption) consommes puis retires, jamais publies;
- capteur general configure mais perime: tous les champs du point reseau (`GRID_DERIVED_FIELDS`) sont retires, aucun repli sur le CT Envoy;
- aucun champ `*_kwhLifetime` n'est produit (voir 6.4).

Reference code:

- src/envoyDerivedFields.js (deriveEnvoyFields, GRID_DERIVED_FIELDS)

## 5. Logique de calcul metier

### 5.1 Calculs derives de base

A partir du point reseau (voir 6): puissance nette `net` (W, negative en export), index `import` et `export` (Wh), et de la production Envoy `prod`:

| Champ | Formule |
|---|---|
| `conso_net/wNow` | `net` |
| `to_grid/wNow` | `abs(net)` si `net < 0`, sinon `0` |
| `from_grid/wNow` | `net` si `net > 0`, sinon `0` |
| `to_grid/wNow_binary` | `1` si `net < 0` (export), sinon `0` |
| `conso_net/energy_flow` | fourni par le capteur general, sinon `producing` si `net < 0`, `consuming` sinon |
| `eco/wNow` | `prod + net` si `net < 0`, sinon `prod` |
| `conso_all/wNow` | `prod + net` |
| `to_grid/whLifetime` | `export` |
| `eco/whLifetime` | `prod - export` (prod rebaselinee par `prod_baseline_wh` en mode capteur general) |
| `conso_all/whLifetime` | `import + eco` |
| `conso_net/whLifetime` | `import - export` |

Pas de clamp a 0 sur les `whLifetime` derives: seul le delta entre deux instants (`_today`/`_yesterday`) a un sens physique quand les index n'ont pas la meme origine (incident 2026-07-23).

Mode Envoy seul sans index import/export (`actEnergyDlvd`/`actEnergyRcvd` absents du CT): `conso_net/whLifetime` et `conso_all/whLifetime` restent ceux des reports `/ivp/meters/reports/consumption` (`whDlvdCum`), `to_grid`/`eco` (whLifetime) ne sont pas produits.

Reference code:

- src/envoyDerivedFields.js

### 5.2 Valeurs journalieres

Le service maintient une reference minuit pour:

- conso_all/whLifetime
- conso_net/whLifetime
- prod/whLifetime
- import/whLifetime
- eco/whLifetime
- grid/whLifetime

Et publie:

- sensor_today = current_lifetime - reference_00h
- sensor_yesterday lors du passage a minuit

#### Detection du changement de jour

`checkAndUpdateMidnightReferences()` ne s'appuie plus sur une fenetre d'horloge fixe (ex: "entre 00h00 et 00h05"). Elle compare simplement la date courante (`getNowPartsInTz().date`) a la derniere date traitee (`this.lastMidnightCheck`) — des que la date differe, le rollover se declenche, quelle que soit l'heure exacte. Cette approche est independante de `polling.interval_ms` : avec l'ancienne fenetre fixe, un intervalle de polling superieur a quelques minutes pouvait faire rater completement le passage a minuit un jour donne (le rollover n'aurait alors plus jamais lieu ce jour-la). Avec la detection par changement de date, le rollover se declenche systematiquement des la premiere iteration de boucle qui observe un nouveau jour — seule sa **precision** depend de la frequence de polling (avec un intervalle tres long, la reference _00h/_yesterday est capturee plus tard dans la journee que minuit exact, mais elle finit toujours par etre capturee).

Le tout premier appel apres le demarrage du service memorise simplement le jour courant sans declencher de rollover (sinon un demarrage en milieu de journee serait pris a tort pour un changement de jour).

#### _00h et _00h_veille: deux index symetriques, yesterday toujours derive

`checkAndUpdateMidnightReferences()` maintient **deux index de minuit** par capteur, traites de facon rigoureusement identique:

- `_00h` (aujourd'hui): l'index absolu capturé en direct sur `currentData`, au moment du rollover.
- `_00h_veille` (hier): au moment du rollover, l'ancien `_00h` (celui qui representait le debut du jour qui vient de se terminer) est recopié tel quel dans `_00h_veille`, **avant** d'etre ecrasé par la nouvelle valeur.

`yesterday` n'est **jamais** son propre etat: il est systematiquement **dérivé** — `yesterday = max(0, round(_00h - _00h_veille))` — partout ou il est publié (au rollover, et au redemarrage via `republishMidnightReferencesToMqtt()`). Exactement le meme principe que `today` (`currentData - _00h`, toujours recalculé, jamais mis en cache) — appliqué ici a la paire `_00h`/`_00h_veille`.

**Pourquoi pas un instantané intermediaire ("previousFullData")**: une version anterieure de ce mecanisme calculait `yesterday` contre un instantané RAM du tick precedent, mis a jour uniquement quand `getCorrectedFullData()` reussissait. En cas d'echecs de polling Envoy repetes et prolonges (deconnexion, souci d'auth — plausible pour un appareil HTTP local), cet instantané pouvait geler silencieusement pres de l'ancien `_00h` pendant des heures, sans autre signal qu'un `warn` répété par tick. Si ce gel avait commencé juste apres le rollover de la veille, le rollover suivant calculait alors un delta minuscule contre une valeur presque identique a l'ancien `_00h` — incident constaté en prod le 2026-08-02 (`prod/yesterday` tombé a 2 Wh au lieu d'environ 15837 Wh), **sans aucun redemarrage du service** (confirmé via `docker compose ps`, uptime continu). `_00h` n'a jamais souffert de ce risque, precisement parce qu'il n'a jamais dependu d'un cache intermediaire — `_00h_veille` reprend ce meme principe pour `yesterday`, eliminant la classe de bug entierement plutot que de la contourner.

#### Validation du snapshot minuit (`assessMidnightSnapshotValidity`)

Avant de geler une valeur comme `_00h`, `checkAndUpdateMidnightReferences()` la valide via `assessMidnightSnapshotValidity(value, previousTodayRef)`. Un `whLifetime` est un compteur cumulatif: il ne peut que croitre d'un jour a l'autre. Sont rejetees:

- une valeur non numerique;
- une valeur retombee a 0 alors que l'ancien `_00h` est non nul;
- une valeur inferieure a l'ancien `_00h` (compteur qui recule);
- un saut depuis l'ancien `_00h` superieur au plafond `limits.max_daily_wh` du capteur (voir plus bas), **multiplie par le nombre de jours ecoules depuis le dernier rollover** (un service arrete 3 jours accepte 3 fois le plafond, sinon le rollover serait rejete indefiniment). Cible notamment `eco`, index derive (`prod - export`) gonflé quand `to_grid` est fige a 0: incident 2026-09-24, `eco_00h` gelé a 730246 au lieu de ~655485, qui bloquait `eco/today` a 0 (delta negatif clampé) pendant des jours.

Ces cas signalent presque toujours une source amont invalide/indisponible exactement au moment du snapshot (payload MQTT `null`/glitch du capteur general — incident 2026-09-21/22: `to_grid`/`conso_net` figes a 0 pendant ~26h, puis geles comme `_00h`). Un ancien `_00h` egal a 0 laisse tout passer (capteur tout juste rebaseline).

Lors d'un changement de jour, tous les `dailySensors` entrent dans `this.pendingMidnightSensors`. Un capteur invalide (ou absent de `currentData`) reste **en attente**: son ancien `_00h` est conserve, un warn `snapshot minuit ignoré` est logge, et le rollover est **retente a chaque cycle suivant** (sans attendre le lendemain) jusqu'a obtenir une lecture valide. Seuls les capteurs effectivement valides sont publies (`_00h`, `yesterday`) et retires de l'attente. Au premier appel apres demarrage, l'attente est vide (pas de rollover).

Complement cote source: `normalizeGeneralMeterIndexWh` traite un champ `null` comme invalide (`NaN`) et non comme 0 (`Number(null) === 0`).

#### Plafond physique des valeurs `today` (garde-fou d'aberration)

`calculateDailyValues()` compare chaque `today` calcule a un plafond en Wh/jour propre au capteur (`limits.max_daily_wh` dans `config.yaml`, cle = nom court du capteur). Si `today` depasse ce plafond, la valeur est jugee aberrante — cas typique: `whLifetime_00h` gele sur une valeur invalide, puis rattrapage brutal de la source amont (incident 2026-09-21/22: `to_grid` aurait affiche 98710 Wh) — et la **derniere valeur plausible** est republiee (0 si aucune n'est connue, par exemple juste apres un redemarrage). Un warn `valeur 'today' jugée aberrante` est logge.

```yaml
limits:
  max_daily_wh:
    prod: 20000        # limite physique de l'installation PV
    to_grid: 20000     # export <= production
    eco: 20000         # autoconsommation <= production
    conso_all: 120000
    conso_net: 120000
```

Valeurs par defaut identiques a l'exemple ci-dessus; un capteur non liste (ou une valeur invalide/`<= 0`) retombe sur le defaut. Le plafond est un seuil **absolu** en Wh/jour, volontairement pas relatif a `_00h`: l'index `_00h` d'un capteur rebaseline (ex: `eco` = prod - baseline - export) n'a aucune valeur absolue significative, et un today normal peut largement le depasser.

#### Persistance de `midnightReferences` et `lastMidnightCheck`

Les references `_00h` et `this.lastMidnightCheck` (dernier jour pour lequel le rollover a ete effectue) sont persistees dans un fichier JSON local (`state.midnight_references_file`, defaut `data/midnight-references-state.json`), ecrit directement (sans etape intermediaire) a chaque changement via `saveMidnightReferencesToDisk()`, et relu de facon synchrone au demarrage via `loadMidnightReferencesFromDisk()` — avant meme la premiere lecture Envoy.

Ces valeurs restent egalement publiees en `retain: true` sur MQTT (`topicData/<sensor>_00h`, `topicData/last_midnight_check`) pour rester visibles/debuggables depuis un client MQTT ou Home Assistant, mais ce ne sont plus des topics utilises pour la restauration au demarrage: attendre une redelivrance de messages retained (le service dormait auparavant 10s apres la connexion MQTT pour ca, cf. historique) rendait la restauration fragile et compliquee a corriger manuellement (il fallait republier un message pour corriger une reference). Le fichier local est desormais la seule source de verite au demarrage, et peut se corriger avec un simple editeur de texte.

**Format du fichier**: pour rester lisible/editable a la main, le JSON sur disque regroupe les references par nom court de capteur, sous deux cles symetriques `index_00h` et `index_00h_veille` — plutot que le format interne a plat (`midnightReferences["conso_all/whLifetime"]`/`midnightReferences["conso_all/whLifetime_veille"]`) utilisé en memoire par le reste du code (`dailySensors`, `calculateDailyValues`, topics MQTT). `yesterday` n'apparait jamais dans ce fichier: il est toujours dérivé des deux index au moment de la publication. La conversion entre les deux formes se fait uniquement dans `loadMidnightReferencesFromDisk()`/`saveMidnightReferencesToDisk()` — le reste du code ne voit jamais le format disque.

```json
{
  "midnightReferences": {
    "index_00h": {
      "conso_all": 301082,
      "conso_net": 195630,
      "eco": 98002,
      "prod": 12822860.485,
      "to_grid": 7450
    },
    "index_00h_veille": {
      "conso_all": 235346,
      "conso_net": 151580,
      "prod": 12801174.374,
      "eco": 76366,
      "to_grid": 7400
    }
  },
  "lastMidnightCheck": "2026-08-02"
}
```

Sans cette persistance, un redemarrage du service tombant pile sur un changement de jour (arret avant minuit, redemarrage apres) ferait perdre le rollover `_yesterday` de ce jour precis: au redemarrage `lastMidnightCheck` serait `undefined`, et le premier appel se contenterait de memoriser le nouveau jour sans jamais calculer `_yesterday` pour le jour manque.

Reference code:

- src/mqttService.js:627 (initializeMissingReferences)
- src/mqttService.js:643 (checkAndUpdateMidnightReferences — persistance + publication retained)
- src/mqttService.js:887 (calculateDailyValues)
- src/mqttService.js:180 / :249 (loadMidnightReferencesFromDisk / saveMidnightReferencesToDisk)

#### Tester le rollover a toute heure (environnement de test)

`lastMidnightCheck` n'etant relu depuis le disque qu'au demarrage du service, on peut forcer un rollover au prochain tick sans attendre minuit reel, quelle que soit l'heure courante:

1. Arreter le service (ou editer avant le tout premier demarrage).
2. `make simulate-midnight-rollover` (ou directement `scripts/simulate-midnight-rollover.sh [--force] [chemin_fichier_etat]`) — recule `lastMidnightCheck` d'un jour dans le fichier d'etat (`data/midnight-references-state.json` par defaut), sans toucher a `midnightReferences`.
3. Redemarrer le service. Au prochain tick de `publishFullLoop()` (`polling.interval_ms`), `checkAndUpdateMidnightReferences()` detecte l'ecart de date et declenche un vrai rollover avec les donnees live du moment.
4. Verifier sur MQTT (`data/*_00h`, `data/*_yesterday`, `data/last_midnight_check`, tous retained) que les valeurs se mettent a jour — `yesterday` est recalculé et publié, comme lors d'un vrai rollover.

**Le script refuse de s'executer si `lastMidnightCheck` est deja la date du jour** (le vrai rollover a deja eu lieu aujourd'hui): forcer un second rollover dans ce cas recopierait le `_00h` tout juste posé dans `_00h_veille`, quasi identique, et produirait un `yesterday` proche de zero — ecrasant la vraie valeur `_00h_veille` qui vient d'etre calculee. `--force` passe outre, en connaissance de cause — jamais sur le fichier d'etat de prod juste apres un vrai rollover (voir l'incident du 2026-08-02 ci-dessus).

Cette procedure manuelle exerce exactement le meme unique chemin de calcul qu'un rollover reel (plus de distinction "chemin de repli"/"chemin precis": `_00h` et `_00h_veille` sont toujours capturés en direct sur `currentData`, redemarrage ou pas) — elle est donc pleinement representative.

## 6. Point reseau et capteur general (optionnel)

### 6.0 Source par defaut: CT net-consumption de l'Envoy

Une installation Envoy S Metered standard a deux CT: `production` (sortie des panneaux) et `net-consumption` (entre le foyer et le reseau). Ce second CT fournit tout le point reseau: `instantaneousDemand` (puissance nette signee), `current`, `actEnergyDlvd` (import) et `actEnergyRcvd` (export) — voir 3.2 et 3.5. **Aucune configuration supplementaire n'est necessaire**: sans section `sensors.general_meter`, tous les champs de 5.1 sont calcules depuis ces deux CT.

### 6.1 Quand utiliser un capteur general

Seulement si le CT net-consumption ne voit pas tout le flux reseau. Exemple (installation vouille): un tableau deporte (borne de recharge) est alimente en aval du compteur mais hors du CT; le CT est aveugle a cette branche. Un capteur bidirectionnel place au point de livraison (aujourd'hui l'ESPHome `general`, JSY-MK-194G, qui publie le bilan canal maison + canal parking) voit alors l'integralite du flux.

Le capteur general **remplace entierement** le CT net-consumption: aucune valeur Envoy du point reseau n'est utilisee, ni en complement ni en repli — leurs index absolus et leur perimetre n'ont rien en commun.

### 6.2 Configuration et payload

```yaml
sensors:
  general_meter:
    topic: "esphome/general/state"
    power_field: "power"                 # W ; signe impose par energy_flow si present
    voltage_field: "voltage"
    current_field: "current"
    energy_flow_field: "energy_flow"     # "producing"/"consuming" (optionnel)
    import_index_field: "energy"
    export_index_field: "produced_energy"
    index_unit: "wh"                     # kwh | wh | auto
    availability_topic: "esphome/general/LWT"
    payload_available: "online"
    payload_not_available: "offline"
    max_age_s: 30
    import_baseline_wh: 0
    export_baseline_wh: 0
    prod_baseline_wh: 0
```

Payload type (ESPHome `general`, 1 Hz):

```json
{
	"power": -412.3,
	"energy_flow": "producing",
	"voltage": 236.1,
	"current": 1.746,
	"energy": 1520,
	"produced_energy": 830
}
```

Les champs sont lus par chemin (`a.b.c` accepte). Un champ index `null` est traite comme invalide, jamais comme `0` (piege `Number(null) === 0`, incident 2026-09-21/22).

### 6.3 Baselines

Index publie = brut - baseline (`import_baseline_wh`, `export_baseline_wh`). Les baselines sont des **constantes de configuration**, jamais capturees ni modifiees par le code; pas de persistance disque. `prod_baseline_wh` rebaseline `prod/whLifetime` pour `eco`/`conso_all` uniquement (le champ publie `prod/whLifetime` reste la valeur absolue Envoy).

**Remplacement d'un capteur: baselines de continuite.** Rebaseliner « a zero » ferait reculer tous les `whLifetime` derives sous les references `_00h` persistees: `today` bloque a 0, snapshot minuit rejete a chaque cycle (« compteur qui recule », voir 5.2) et reset des capteurs `total_increasing` cote HA. On choisit donc, au meme instant `t0`:

- `import_baseline_wh = brut_import_nouveau(t0) - import_publie(t0)`
- `export_baseline_wh = brut_export_nouveau(t0) - to_grid/whLifetime(t0)`
- `prod_baseline_wh` inchange

avec `import_publie = conso_net/whLifetime + to_grid/whLifetime`. Les baselines peuvent etre negatives. Exemple de la bascule Zigbee → ESPHome du 2026-10-25 (#220): index ESPHome partis de 0, valeurs publiees figees a la bascule `conso_net/whLifetime = 2823210` et `to_grid/whLifetime = 114010`, d'ou `import_publie = 2937220`, `import_baseline_wh = -2937220`, `export_baseline_wh = -114010`.

Garde-fou monotone: tant que la baseline ne change pas, une lecture qui ferait baisser l'index est un glitch (capteur qui redemarre, payload corrompu) et est ignoree.

Tant qu'aucune lecture valide n'a ete recue depuis le demarrage, les index sont **indefinis** (jamais `0`): aucun `whLifetime` du point reseau n'est publie (correctif de l'incident 2026-10-25, ou des `0` retained etaient publies au redemarrage).

### 6.4 Garde de fraicheur

Le capteur general est **perime** si:

- le topic de disponibilite (`availability_topic`, optionnel) annonce `payload_not_available` — payload brut (LWT ESPHome) ou JSON `{"state": "offline"}` (Zigbee2MQTT);
- ou aucun message exploitable n'a ete recu depuis le demarrage;
- ou le dernier message date de plus de `max_age_s` (30 s par defaut).

Un message de donnees exploitable remet le capteur en ligne, meme si le LWT retained dit encore `offline`.

Tant qu'il est perime:

- boucle full: tous les champs du point reseau (5.1) sont retires — rien n'est republie, les messages retained precedents restent; les `_today` correspondants ne sont plus calcules; le topic JSON `conso_net` (8.4) n'est pas publie;
- rollover minuit: les capteurs concernes restent en attente et sont retentes a chaque cycle jusqu'au retour du capteur (voir 5.2);
- boucle raw: `conso_net_wNow`, `conso_all_wNow` et `conso_net_energy_flow` ne sont plus publies;
- `health/general_meter_problem` passe a `ON` (binary_sensor HA `problem`, categorie diagnostic) et `health/general_meter_last_seen_ts` reste fige sur le dernier message (voir 9.7). Les transitions sont journalisees (`warn` / `info`).

Ces deux champs de sante n'existent que si un capteur general est configure.

#### Champs kWh: jamais publies, calcules a l'affichage cote Home Assistant

`deriveEnvoyFields()` ne produit aucun champ `*_kwhLifetime`: seul le Wh est publie sur MQTT. `src/device-def/sensors-def.json` declare des sensors HA "virtuels" (`source_field: "prod/whLifetime"` + `value_template` /1000): `publishHaAutodiscoveryDynamic()` (src/ha/discovery.js) les abonne au topic Wh avec leur propre config de decouverte (`unit_of_measurement: kWh`). Concerne `prod`, `conso_net`, `conso_all`, `to_grid`, `eco`.

#### Autodiscovery Home Assistant

Les champs absents de `sensors-def.json` sont ignores. Avec un capteur general configure, les champs du point reseau et leurs `_today`/`_yesterday` sont declares a l'autodiscovery meme s'ils sont absents au moment de la publication (capteur pas encore lu ou perime au demarrage).

Reference code:

- src/envoyDerivedFields.js (deriveEnvoyFields, GRID_DERIVED_FIELDS)
- src/mqttService.js (parseGeneralMeterPayload, applyGeneralMeterReading, handleGeneralMeterAvailability, isGeneralMeterStale, getExternalInputs, publishHealth)

## 7. Mode haute frequence

Activation:

- high_frequency.enabled: true
- high_frequency.interval_ms: ex 1000

Comportement:

- boucle raw qui appelle getRawData
- publication sur base/serial/raw/field
- messages non retained
- point reseau depuis la meme source que la boucle full (CT net-consumption, ou capteur general s'il est configure et frais — voir 6.4)
- pas de recalcul journalier dans cette boucle

Reference code:

- src/mqttService.js (publishRawLoop, publishGeneralMeterRawPower)

## 8. Topics MQTT publies

### 8.1 Etat service

- base/serial/lwt: online|offline (retained)

### 8.2 Donnees full

- base/serial/data/field (retained)
- base/serial/data/*_00h (retained)
- base/serial/data/*_today (retained)
- base/serial/data/*_yesterday (retained)
- base/serial/data/last_midnight_check (retained, technique — dernier jour de rollover, voir 5.2)

**Convention de nommage `prod`/`conso_all`/`conso_net`/`to_grid`/`from_grid`/`eco`/`health`**: ces familles sont publiees sous un sous-topic dedie plutot qu'un nom de champ plat: `base/serial/data/prod/whLifetime`, `base/serial/data/conso_net/wNow`, `base/serial/data/to_grid/whLifetime`, `base/serial/data/eco/whLifetime`, etc. (le nom de champ interne contient directement le `/`, que `publishFields()` transforme en sous-topic). Les cles internes sans `/` prefixees par `_` (ex: `_envoyNetImportWh`) ne sont jamais publiees. `getRawData()` (8.3) publie de son cote `prod_wNow`/`conso_all_wNow`/`conso_net_wNow` (sans suffixe `_eim`).

**Pas de champ `*_kwhLifetime`**: le kWh n'est jamais publie comme champ MQTT — seul le Wh (`whLifetime`) l'est. Le kWh est calcule a l'affichage par Home Assistant via un sensor "virtuel" (`source_field` + `value_template` de division par 1000, voir `src/device-def/sensors-def.json` et 6.3 "Champs kWh").

### 8.3 Donnees raw

- base/serial/raw/field (non retained)

Champs publies a chaque tick `high_frequency.interval_ms`:

- `prod_wNow`, `prod_whLifetime` (Wh, index cumulé du compteur production — même endpoint que `prod_wNow`, absent si non fourni par l'Envoy), `timestamp` — issus de `getRawData()`;
- `conso_net_wNow`, `conso_all_wNow` (= `prod_wNow + conso_net_wNow`), `conso_net_energy_flow` — depuis le point reseau:
  - mode Envoy seul: CT net-consumption (`instantaneousDemand`), `energy_flow` deduit du signe;
  - capteur general: dernier etat connu, **uniquement s'il est frais** (voir 6.4); perime ou jamais lu, ces trois champs ne sont pas publies.

Avec un capteur general, `conso_net_wNow`/`conso_all_wNow`/`conso_net_energy_flow` sont aussi republies immediatement a chaque message du capteur (`publishGeneralMeterRawPower`), en plus du heartbeat au rythme Envoy.

### 8.4 Capteurs JSON dedies

- topic pv_production: energy, power, voltage, current
- topic conso_net: energy, energy_flow, power_cons, power, voltage, current — non publie si le point reseau est indisponible (capteur general perime), pour ne jamais envoyer `energy: 0` retained

Reference code:

- src/ha/energySensors.js:42

### 8.5 Donnees debug (mode debug uniquement)

Actif seulement si `logging.level` (ou `LOG_LEVEL`) vaut `debug`. A chaque cycle de la boucle full, republie le dernier payload brut de chaque endpoint Envoy (avant tout renommage/calcul par `getAllEnvoyData()`, voir 3.x), sur un sous-topic distinct par source — pratique pour inspecter la reponse exacte de l'Envoy sans sniffer HTTP/MQTT externe:

- base/serial/debug/meters_info (retained) — reponse brute de `/ivp/meters` (voir 3.1)
- base/serial/debug/meters_readings (retained) — reponse brute de `/ivp/meters/readings` (voir 3.2)
- base/serial/debug/consumption_reports (retained) — reponse brute de `/ivp/meters/reports/consumption` (voir 3.3)
- base/serial/debug/production_v1 (retained) — reponse brute de `/api/v1/production` (voir 3.4)
- base/serial/debug/general_meter (retained, uniquement si un capteur general est configure) — dernier payload MQTT brut recu du capteur, tel quel (avant `parseGeneralMeterPayload()`, voir 6.2)

`meters_info` ne change qu'au rythme du cache (`EnvoyApi.METERS_INFO_CACHE_TTL_MS`, 6h par defaut — voir 3.1): la valeur republiee peut donc etre agee de plusieurs heures, ce n'est pas un payload frais a chaque cycle. `general_meter` n'est publie que si un payload a deja ete recu au moins une fois depuis le demarrage du service.

Reference code:

- src/envoyApi.js:294-363 (capture de `lastRawPayloads` dans getMetersInfo/getMetersReadings/getConsumptionReports/getProductionV1)
- src/mqttService.js:682 (publishDebugPayloads)

## 9. Reference complete des champs produits

Tableau de tous les champs publies sous `topicData` (`base/serial/data/*`), avec leur origine technique (endpoint + champ brut) ou le calcul qui les produit, et leur description. "Point reseau" designe la source resolue en 6: CT `net-consumption` de l'Envoy par defaut, ou capteur general s'il est configure.

Les lignes `*/kwhLifetime` ne sont **jamais publiees comme champ MQTT**: ce sont des sensors HA "virtuels" (`source_field` + `value_template` /1000, voir 6.3 "Champs kWh" et `src/device-def/sensors-def.json`), affiches par Home Assistant a partir du topic Wh correspondant.

### 9.1 Production

| Champ | Origine / Calcul | Description |
|---|---|---|
| `prod/wNow` | `/ivp/meters/readings`, compteur `production`, `instantaneousDemand` | Puissance instantanee produite par les panneaux (W) |
| `prod/wNow_binary` | Calcule: `1` si `prod/wNow > 5` sinon `0` | Indicateur binaire "production active" (seuil de 5W pour ignorer le bruit de mesure nocturne) |
| `prod/voltage` | `/ivp/meters/readings`, compteur `production`, `voltage` | Tension mesuree cote production (V) |
| `prod/current` | `/ivp/meters/readings`, compteur `production`, `current` | Courant mesure cote production (A) |
| `prod/whLifetime` | `/ivp/meters/readings`, compteur `production`, `actEnergyDlvd` | Energie produite cumulee depuis l'installation (Wh) — fiable, toujours lue sur l'Envoy |
| `prod/kwhLifetime` | Sensor HA virtuel: `source_field: "prod/whLifetime"`, `value_template` /1000 | Affichage kWh, non publie sur MQTT |
| `prod/wattHoursToday` | `/api/v1/production`, `wattHoursToday` | Energie produite depuis minuit selon l'Envoy lui-meme (indicatif, non utilise dans les calculs de `*_today`, voir 3.5) |
| `prod/today` | Calcule, voir 9.5 | Production depuis minuit (Wh), calcul interne |
| `prod/yesterday` | Calcule, voir 9.5 | Production de la veille (Wh) |

### 9.2 Consommation nette (point reseau)

| Champ | Origine / Calcul | Description |
|---|---|---|
| `conso_net/wNow` | Point reseau: `instantaneousDemand` du CT net-consumption, ou `power_field` du capteur general | Bilan de puissance net instantane (W): positif = import, negatif = export |
| `conso_net/current` | Point reseau: `current` du CT, ou `current_field` du capteur general | Courant au point reseau (A) |
| `conso_net/energy_flow` | Capteur general (`energy_flow_field`), sinon deduit du signe de `conso_net/wNow` | `producing` (export) / `consuming` (import) |
| `conso_net/whLifetime` | `import - export` (point reseau); repli mode Envoy seul sans index: report `net-consumption` `whDlvdCum` | Solde net cumule (Wh) |
| `conso_net/kwhLifetime` | Sensor HA virtuel (`source_field: "conso_net/whLifetime"`) | Affichage kWh, non publie sur MQTT |

### 9.3 Consommation totale

| Champ | Origine / Calcul | Description |
|---|---|---|
| `conso_all/wNow` | `prod/wNow + conso_net/wNow` | Puissance totale consommee par le foyer (W) |
| `conso_all/rmsCurrent` | `/ivp/meters/reports/consumption`, `total-consumption`, `rmsCurrent` | Courant RMS cote consommation totale (A), brut Envoy |
| `conso_all/whLifetime` | `import + eco/whLifetime`; repli mode Envoy seul sans index: report `total-consumption` `whDlvdCum` | Energie totale consommee cumulee (Wh) |
| `conso_all/kwhLifetime` | Sensor HA virtuel (`source_field: "conso_all/whLifetime"`) | Affichage kWh, non publie sur MQTT |

### 9.4 Reseau et autoconsommation (to_grid / from_grid / eco)

| Champ | Origine / Calcul | Description |
|---|---|---|
| `to_grid/wNow` | `abs(conso_net/wNow)` si negatif, sinon `0` | Puissance exportee instantanee (W) |
| `to_grid/wNow_binary` | `1` si `conso_net/wNow < 0` (export), sinon `0` | Indicateur binaire "en export" a l'instant T (avant v0.3.1: inverse, 1 en import) |
| `from_grid/wNow` | `conso_net/wNow` si positif, sinon `0` | Puissance tiree du reseau (W) |
| `to_grid/whLifetime` | Index export du point reseau (`actEnergyRcvd` du CT, ou `export_index_field` - baseline) | Energie exportee cumulee (Wh) |
| `eco/wNow` | `prod/wNow + conso_net/wNow` si ce dernier est negatif, sinon `prod/wNow` | Puissance autoconsommee (W) |
| `eco/whLifetime` | `prod/whLifetime - to_grid/whLifetime` (prod rebaselinee en mode capteur general) | Energie autoconsommee cumulee (Wh) |

### 9.5 Journalier (`_today` / `_yesterday` / `_00h`)

Applicable a chaque capteur de `dailySensors`: `conso_all`, `conso_net`, `prod`, `import`, `eco`, `grid` (au niveau `whLifetime`).

| Champ | Origine / Calcul | Description |
|---|---|---|
| `<capteur>_today` | Calcule: `max(0, round(whLifetime actuel - reference _00h))` | Valeur cumulee depuis minuit, heure locale (`timezone.name`). Plafonnee par `limits.max_daily_wh` (voir 5.2): au-dela, derniere valeur plausible republiee |
| `<capteur>_yesterday` | Calcule: valeur de `<capteur>_today` figee au moment du dernier changement de jour detecte (rollover) | Valeur de la veille, mise a jour une fois par jour au rollover, stable le reste du temps |
| `<capteur>_whLifetime_00h` (topic technique, retained) | Recopie de la reference interne `midnightReferences[<capteur>]` | Reference whLifetime prise a minuit, utilisee en interne pour calculer `*_today`; publiee pour debug/HA, pas un calcul en soi |

### 9.7 Sante

| Champ | Origine / Calcul | Description |
|---|---|---|
| `health/problem` | `ON` apres `health.failure_threshold` cycles full consecutifs en echec | Alerte polling Envoy |
| `health/last_success_ts`, `health/consecutive_failures`, `health/last_error` | Etat du cycle full | Diagnostic polling Envoy |
| `health/general_meter_problem` | `ON` si le capteur general est perime (6.4) — uniquement si configure | Alerte capteur general |
| `health/general_meter_last_seen_ts` | Date du dernier message exploitable du capteur general — uniquement si configure | Diagnostic capteur general |

### 9.8 Divers / technique

| Champ | Origine / Calcul | Description |
|---|---|---|
| `timestamp` | Calcule: `Math.floor(Date.now() / 1000)` au moment de l'appel | Horodatage Unix (s) de la lecture |
| `timestamp_text` | Calcule: `isoNowSeconds()` | Horodatage ISO 8601 (lisible) de la lecture |
| `last_midnight_check` (topic technique, retained) | Recopie de `this.lastMidnightCheck` | Dernier jour (`YYYY-MM-DD`) pour lequel le rollover minuit a ete effectue. Debug uniquement — la restauration au demarrage se fait depuis le fichier local, pas ce topic (voir 5.2) |

### 9.9 Capteurs JSON dedies (topics separes)

Repackagent des champs deja documentes ci-dessus, sans nouveau calcul — voir `src/ha/energySensors.js`. Le kWh n'existant plus comme champ MQTT (voir 6.3), `energy` est ici calcule inline (`toKwh()`, `whLifetime / 1000` arrondi a 3 decimales) plutot que lu depuis un champ `*_kwhLifetime`:

- Topic `pv_production`: `energy` (= `prod/whLifetime / 1000`), `power` (= `prod/wNow`), `voltage` (= `prod/voltage`), `current` (= `prod/current`)
- Topic `conso_net`: `energy` (= `conso_net/whLifetime / 1000`), `energy_flow` (`"consuming"`/`"producing"` selon le signe de `conso_net/wNow`), `power_cons` (= `max(0, conso_net/wNow)`), `power` (= `conso_net/wNow`), `voltage`, `current`

## 10. Cas limites et garanties

- Sans capteur general: tout le point reseau vient du CT net-consumption de l'Envoy.
- Capteur general configure mais jamais lu, annonce hors ligne ou muet depuis plus de `max_age_s`: aucun champ du point reseau publie (pas de valeur figee, pas de repli sur le CT), `health/general_meter_problem` a `ON`.
- Index du capteur general en baisse (glitch, redemarrage): lecture ignoree (garde-fou monotone, 6.3).
- Champ index `null`: invalide, jamais lu comme `0`.
- Si erreur endpoint: la boucle continue, warning logge.
- Si token expire: renouvellement, repli sur l ancien token si le cloud est injoignable.
- Si 401: token oublie, reauth + retry automatique.

## 11. Checklist d integration Docusaurus

1. Conserver le frontmatter du fichier.
2. Ajouter ce document dans la sidebar Docusaurus.
3. Lier cette page depuis la doc de configuration.
4. Optionnel: ajouter une page annexe avec exemples reels de payload Envoy.

