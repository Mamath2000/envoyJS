/**
 * Calcule les champs derives (to_grid/from_grid/eco/conso_all/conso_net) a
 * partir des champs bruts normalises d'Envoy et, si configure, des lectures du
 * capteur general. Fonction pure, un seul passage de calcul.
 *
 * Deux sources possibles pour le "point reseau" (solde import/export du
 * foyer), une seule utilisee a la fois:
 *   - par defaut, le compteur net-consumption de l'Envoy (CT bidirectionnel
 *     entre la maison et le reseau): instantaneousDemand, current,
 *     actEnergyDlvd (import) et actEnergyRcvd (export). C'est le cas
 *     standard d'une installation Envoy S Metered: les deux sondes du boitier
 *     suffisent a tout calculer.
 *   - en option, un capteur general externe (inputs.generalMeterConfigured),
 *     pour une installation ou le CT net-consumption ne voit pas tout le flux
 *     reseau (ex: tableau deporte en aval du compteur mais hors CT). Il
 *     remplace alors entierement le CT net-consumption — jamais de melange des
 *     deux sources, dont les index absolus n'ont rien en commun.
 *
 * Les formules sont les memes quelle que soit la source (voir plus bas):
 * eco = prod - export, conso_all = import + eco, conso_net = import - export.
 *
 * Aucun champ kWh n'est calcule ici: le kWh est toujours simplement le Wh /
 * 1000, donc affiche cote Home Assistant via un value_template sur le topic
 * Wh existant plutot que publie comme un champ MQTT separe (voir
 * sensors-def.json / source_field, et src/ha/discovery.js).
 */

// Cles internes de rawFields (pas des topics: sans "/", et retirees par
// deriveEnvoyFields avant toute publication) portant les index cumules
// import/export du CT net-consumption, voir envoyApi.processMetersNetConsumptionData.
export const ENVOY_NET_IMPORT_WH_KEY = "_envoyNetImportWh";
export const ENVOY_NET_EXPORT_WH_KEY = "_envoyNetExportWh";

// Champs qui dependent du point reseau: retires tant que le capteur general
// configure est perime (voir mqttService.isGeneralMeterStale), plutot que de
// republier des valeurs figees ou de retomber sur un CT Envoy qui ne voit pas
// le meme perimetre. Sert aussi a declarer ces champs a l'autodiscovery HA
// meme quand ils sont absents au moment de la publication de la decouverte.
export const GRID_DERIVED_FIELDS = [
  "conso_net/wNow",
  "conso_net/current",
  "conso_net/energy_flow",
  "conso_net/whLifetime",
  "conso_all/wNow",
  "conso_all/whLifetime",
  "to_grid/wNow",
  "to_grid/wNow_binary",
  "to_grid/whLifetime",
  "from_grid/wNow",
  "eco/wNow",
  "eco/whLifetime",
];

function energyFlowFromPower(powerW) {
  return powerW < 0 ? "producing" : "consuming";
}

// Resout le point reseau depuis la source active: { powerW, currentA,
// energyFlow, importWh, exportWh, prodBaselineWh } — valeurs NaN/undefined si
// indisponibles.
function resolveGridInputs(adjusted, envoyImportWh, envoyExportWh, inputs) {
  if (inputs.generalMeterConfigured) {
    return {
      powerW: Number(inputs.generalMeterPowerW),
      currentA: Number(inputs.generalMeterCurrentA),
      energyFlow: inputs.generalMeterEnergyFlow,
      importWh: Number(inputs.generalMeterImportWhLifetime),
      exportWh: Number(inputs.generalMeterExportWhLifetime),
      prodBaselineWh: Number(inputs.prodBaselineWh),
    };
  }

  return {
    powerW: Number(adjusted["conso_net/wNow"]),
    currentA: Number(adjusted["conso_net/current"]),
    energyFlow: undefined,
    importWh: envoyImportWh,
    exportWh: envoyExportWh,
    // Mode Envoy seul: prod et import/export sont lus sur le meme boitier,
    // depuis la meme mise en service — aucune baseline a appliquer.
    prodBaselineWh: NaN,
  };
}

export function deriveEnvoyFields(rawFields, inputs = {}) {
  if (!rawFields || typeof rawFields !== "object") return rawFields;

  const adjusted = { ...rawFields };

  const envoyImportWh = Number(adjusted[ENVOY_NET_IMPORT_WH_KEY]);
  const envoyExportWh = Number(adjusted[ENVOY_NET_EXPORT_WH_KEY]);
  delete adjusted[ENVOY_NET_IMPORT_WH_KEY];
  delete adjusted[ENVOY_NET_EXPORT_WH_KEY];

  // Champ temps réél :

  // Bruit de veille des micro-onduleurs: hors production, les panneaux
  // consomment 2-3W (auto-alimentation), ce que l'Envoy remonte tel quel sur
  // prod/wNow. Sans ce clamp, le TOR (prod/wNow_binary) et eco/wNow
  // interpretent ce bruit comme une production reelle.
  const rawProdW = Number(adjusted["prod/wNow"]);
  if (Number.isFinite(rawProdW) && rawProdW <= 3) {
    adjusted["prod/wNow"] = 0;
  }

  if (inputs.generalMeterConfigured) {
    // Le capteur general remplace le CT net-consumption: aucune valeur Envoy
    // du point reseau ne doit survivre (ni en repli si le capteur est absent
    // ou perime), elles ne mesurent pas le meme perimetre.
    for (const field of GRID_DERIVED_FIELDS) delete adjusted[field];
    if (inputs.generalMeterStale) return adjusted;
  }

  const grid = resolveGridInputs(adjusted, envoyImportWh, envoyExportWh, inputs);

  if (Number.isFinite(grid.powerW)) {
    const netPowerW = Math.round(grid.powerW);
    adjusted["conso_net/wNow"] = netPowerW;

    adjusted["to_grid/wNow"] = netPowerW < 0 ? Math.abs(netPowerW) : 0;
    adjusted["to_grid/wNow_binary"] = netPowerW < 0 ? 1 : 0;
    // Complement de to_grid/wNow (export): puissance reellement tiree du
    // reseau en cet instant, 0 si on exporte.
    adjusted["from_grid/wNow"] = netPowerW > 0 ? netPowerW : 0;

    // Sens du flux: tel que remonté par le capteur general s'il le fournit,
    // sinon deduit du signe (convention du capteur: "producing" si export).
    adjusted["conso_net/energy_flow"] = grid.energyFlow ?? energyFlowFromPower(netPowerW);

    const prodW = Number(adjusted["prod/wNow"]);
    if (Number.isFinite(prodW)) {
      adjusted["eco/wNow"] = netPowerW < 0 ? prodW + netPowerW : prodW;

      // conso_all/wNow ("consommation totale du foyer, tous circuits"): meme
      // identite que conso_all_wNow cote raw (voir mqttService.publishRawLoop)
      // — ce qui est consomme = ce qui est produit + solde net (importe si
      // positif, deduit si negatif/export).
      adjusted["conso_all/wNow"] = Math.round(prodW + netPowerW);
    }
  }

  // Un seul champ voltage suffit cote HA (prod/voltage, Envoy — toujours
  // fiable, voir sensors-def.json): pas de conso_net/voltage distinct.
  if (Number.isFinite(grid.currentA)) {
    adjusted["conso_net/current"] = Number(grid.currentA.toFixed(3));
  }

  // Index energie
  const prodWhLifetime = Number(adjusted["prod/whLifetime"]);

  // Capteur general uniquement: prod/whLifetime (publié tel quel, jamais
  // modifié: c'est la vraie valeur absolue depuis l'installation des
  // panneaux) vit depuis bien plus longtemps que les index du capteur
  // general (baselinés a la pose). Pour que eco/conso_all restent coherents
  // avec ces index, on utilise ici une version elle aussi rebaselinée de prod
  // (constante de config, jamais recapturée), sans jamais toucher au champ
  // publié prod/whLifetime lui-meme.
  const prodWhLifetimeSinceReset = Number.isFinite(grid.prodBaselineWh) && Number.isFinite(prodWhLifetime)
    ? prodWhLifetime - grid.prodBaselineWh
    : prodWhLifetime;

  // Index cumules import/export du point reseau: deux registres independants
  // (actEnergyDlvd/actEnergyRcvd du CT Envoy, ou les deux index du capteur
  // general). eco/whLifetime (autoconsommation) se deduit par conservation
  // d'energie: ce qui est produit = ce qui est autoconsomme + ce qui est
  // exporte.
  //
  // Pas de clamp a 0 ici, volontairement: rien ne garantit que la baseline
  // prod et celles du capteur general aient ete relevées exactement au meme
  // instant — la difference absolue peut donc etre negative, sans aucune
  // signification physique en tant que "total depuis toujours". Ce qui compte,
  // et qui reste correct malgre ce decalage arbitraire, c'est le delta entre
  // deux instants (_today/_yesterday, via _00h): ce decalage s'annule dans la
  // soustraction, et le delta est physiquement toujours >= 0. Un clamp a 0 ici
  // ecraserait ce delta a chaque cycle des que le decalage d'origine est
  // negatif, rendant _today/_yesterday definitivement bloques a 0 (incident
  // 2026-07-23 avec l'ancienne approche EDF).
  if (Number.isFinite(grid.exportWh)) {
    adjusted["to_grid/whLifetime"] = Math.round(grid.exportWh);

    if (Number.isFinite(prodWhLifetimeSinceReset)) {
      adjusted["eco/whLifetime"] = Math.round(prodWhLifetimeSinceReset - grid.exportWh);

      // conso_all/whLifetime ("consommation totale du foyer, tous circuits"):
      // meme conservation, un terme de plus. Ce qui est consomme = ce qui est
      // importe + ce qui est autoconsomme (eco). Remplace le report
      // total-consumption Envoy (whDlvdCum) quand les deux index sont connus.
      if (Number.isFinite(grid.importWh)) {
        adjusted["conso_all/whLifetime"] = Math.round(grid.importWh + adjusted["eco/whLifetime"]);
      }
    }
  }

  // conso_net/whLifetime ("solde net"): import - export, les deux venant de la
  // meme source (donc grandeur veritablement absolue, contrairement a eco
  // ci-dessus). Remplace le report net-consumption Envoy (whDlvdCum).
  if (Number.isFinite(grid.importWh) && Number.isFinite(grid.exportWh)) {
    adjusted["conso_net/whLifetime"] = Math.round(grid.importWh - grid.exportWh);
  }

  return adjusted;
}
