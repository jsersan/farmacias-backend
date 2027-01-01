#!/usr/bin/env node
/**
 * scraper-runner.js  v6
 * ─────────────────────────────────────────────────────────────────
 * Se ejecuta en GitHub Actions (IPs limpias, sin bloqueo de WAF).
 * Genera  guardias-output.json  que el frontend lee vía Gist público.
 *
 * Cambios respecto a v5:
 *  ✅  Bizkaia — vuelve a la fuente oficial (cofbizkaia.eus)
 * ─────────────────────────────────────────────────────────────────
 */

const puppeteer = require('puppeteer');
const fs        = require('fs');

const TIMEOUT = parseInt(process.env.TIMEOUT_MS || '45000', 10);
const delay   = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Repite una operación si falla, esperando cada vez un poco más. */
async function reintentar(fn, intentos = 3, espera = 5000) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= intentos) throw e;
      console.log(`↻ Intento ${i} fallido (${e.message}). Reintentando...`);
      await delay(espera * i);
    }
  }
}

/* ═══════════════════════════════════════════════════════════════ *
 *  HELPERS                                                          *
 * ═══════════════════════════════════════════════════════════════ */

/** Fecha YYYY-MM-DD (para la API de Gipuzkoa). */
function fechaISO() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Fecha dd/mm/yyyy (por si se necesita en formularios GET). */
function fechaDMY() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

/** Elimina duplicados según una función clave. */
function dedup(arr, keyFn) {
  const seen = new Set();
  return arr.filter(item => {
    const k = keyFn(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}


/* ═══════════════════════════════════════════════════════════════ *
 *  GIPUZKOA  —  API interna cofgipuzkoa.pretools.net                *
 * ═══════════════════════════════════════════════════════════════ */

/**
 * Consulta las guardias de un municipio desde Node (no desde la página):
 * así no interviene CORS y, si falla, se ve la causa real.
 */
async function consultarGipuzkoa(municipio, fecha) {
  // Mismos códigos de tipo que usa la web del COF Gipuzkoa
  const DIA   = '694c2fd7-6c2f-ed11-9db1-0022489d69fc';
  const NOCHE = '107665e3-7832-ed11-9db1-0022489c80ec';

  const r = await fetch('https://cofgipuzkoa.pretools.net/buscarFarmaciasGuardia', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Origin':       'https://www.cofgipuzkoa.eus',
      'Referer':      'https://www.cofgipuzkoa.eus/',
      'User-Agent':   'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36'
    },
    body: JSON.stringify({ municipio, fecha, festivos: [] }),
    signal: AbortSignal.timeout(TIMEOUT)
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);

  const data = await r.json();
  return data.map(f => ({
    nombre:    f.nombre    || '',
    direccion: f.direccion || '',
    municipio: f.poblacion || '',
    telefono:  f.telefono  || '',
    provincia: 'GIPUZKOA',
    horario:   f.tipo === DIA || f.tipo === '13h' ? '09:00 - 22:00'
             : f.tipo === NOCHE                   ? '22:00 - 09:00'
             : f.horario || ''                    // refuerzos
  }));
}

async function scrapeGipuzkoa(page) {
  console.log('\n🔵 GIPUZKOA: navegando...');
  const fecha = fechaISO();

  await page.goto(
    'https://www.cofgipuzkoa.eus/ciudadano/farmacias-gipuzkoa/farmacias-de-guardia-2/',
    { waitUntil: 'networkidle2', timeout: TIMEOUT }
  );

  // Cerrar banner de cookies
  try {
    await page.waitForSelector(
      '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll',
      { timeout: 4000 }
    );
    await page.click('#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll');
    await delay(1000);
  } catch (_) { /* sin banner */ }

  await page.waitForSelector('#municipio', { timeout: TIMEOUT });

  const municipios = await page.evaluate(() =>
    Array.from(document.getElementById('municipio').options)
      .filter(o => o.value && o.value !== '')
      .map(o => ({ id: o.value, nombre: o.text }))
  );
  console.log(`🔵 GIPUZKOA: ${municipios.length} municipios`);

  const resultado = [];
  const fallos    = [];

  for (const m of municipios) {
    try {
      // Tras el primer municipio perdido no se reintenta: evita agotar los 15 min del job
      const intentos = fallos.length ? 1 : 3;
      resultado.push(...await reintentar(() => consultarGipuzkoa(m.id, fecha), intentos));
    } catch (e) {
      const causa = e.cause?.code || e.cause?.message || '';
      fallos.push(`${m.nombre}: ${e.message} ${causa}`.trim());
      // Cinco fallos: el problema es general, no insistir
      if (fallos.length === 5) break;
    }
    await delay(100);                         // cortesía con el servidor
  }

  if (fallos.length) {
    console.log(`⚠️  GIPUZKOA: ${fallos.length} consultas fallidas. Ejemplos: ${fallos.slice(0, 3).join(' | ')}`);
  }
  if (resultado.length === 0 || fallos.length === 5) {
    // Mejor los datos anteriores que una lista a medias
    throw new Error(fallos[0] || 'la API responde, pero sin ninguna farmacia');
  }

  // ── Deduplicar, juntando los horarios de los distintos turnos ──
  const porClave = new Map();
  for (const f of resultado) {
    const clave = `${f.nombre}|${f.direccion}|${f.municipio}`.toLowerCase();
    const previa = porClave.get(clave);
    if (!previa) porClave.set(clave, { ...f });
    else if (f.horario && !previa.horario.includes(f.horario)) {
      previa.horario = previa.horario ? `${previa.horario}, ${f.horario}` : f.horario;
    }
  }
  const unicos = [...porClave.values()];

  console.log(
    `✅ GIPUZKOA: ${unicos.length} farmacias únicas ` +
    `(descartadas ${resultado.length - unicos.length} duplicadas)`
  );
  return unicos;
}


/* ═══════════════════════════════════════════════════════════════ *
 *  ÁLAVA  —  cofalava.org  (listado .ft-td del plugin WP Maps)      *
 *  El listado completo aparece sin interacción al cargar la página. *
 *  VALIDADO: 13 farmacias únicas en prueba local.                   *
 * ═══════════════════════════════════════════════════════════════ */

async function scrapeAlava(page) {
  console.log('\n🟢 ÁLAVA: navegando...');

  await page.goto('https://cofalava.org/farmacias-de-guardia/', {
    waitUntil: 'networkidle2',
    timeout: TIMEOUT
  });

  // Cookies (si aparecen)
  try {
    await page.waitForSelector('[aria-label="Aceptar todo"]', { timeout: 4000 });
    await page.click('[aria-label="Aceptar todo"]');
    await delay(1500);
  } catch (_) { /* sin banner */ }

  // Esperar a que el listado de farmacias se renderice
  try {
    await page.waitForSelector('li.fc-component-text', { timeout: 20000 });
  } catch (_) {
    console.log('🟢 ÁLAVA: no aparecieron filas li.fc-component-text');
    return [];
  }
  await delay(2000); // margen para que carguen todas

  const farmacias = await page.evaluate(() => {
    const limpiarDireccion = txt =>
      txt.replace(/\s*Cómo ir\s*$/i, '').replace(/\s+/g, ' ').trim();

    const primerTelefono = txt => {
      const m = txt.match(/\d{9}/);          // primer número de 9 dígitos
      return m ? m[0] : '';
    };

    const filas = Array.from(document.querySelectorAll('li.fc-component-text'));
    const results = [];

    filas.forEach(li => {
      const celdas = Array.from(li.querySelectorAll('.ft-td'))
        .map(td => td.textContent.replace(/\s+/g, ' ').trim());

      // Estructura: [Farmacia, Dirección, Población, Teléfono, Horario, extra]
      if (celdas.length < 4) return;

      const nombre = celdas[0];
      if (!nombre || /^farmacia$/i.test(nombre)) return;   // descartar cabecera

      results.push({
        nombre,
        direccion: limpiarDireccion(celdas[1] || ''),
        municipio: celdas[2] || 'Álava',
        telefono:  primerTelefono(celdas[3] || ''),
        provincia: 'ARABA',
        horario:   (celdas[4] || '').replace(/[\s\/]+$/, '')
      });
    });

    return results;
  });

  // Una farmacia con varios turnos sale una sola vez, con todos sus horarios
  const porClave = new Map();
  for (const f of farmacias) {
    const clave = `${f.nombre.toLowerCase()}|${f.municipio.toLowerCase()}`;
    const previa = porClave.get(clave);
    if (!previa) porClave.set(clave, f);
    else if (!previa.horario.includes(f.horario)) previa.horario += `, ${f.horario}`;
  }
  const unicos = [...porClave.values()];

  console.log(
    `✅ ÁLAVA: ${unicos.length} farmacias únicas ` +
    `(descartadas ${farmacias.length - unicos.length} duplicadas por turno)`
  );
  return unicos;
}


/* ═══════════════════════════════════════════════════════════════ *
 *  BIZKAIA  —  v6  (fuente oficial: COF Bizkaia)                   *
 *  Tablas en el HTML, agrupadas bajo "Horario : hh:mm - hh:mm".    *
 *  Columnas: Municipio | Zona | Farmacia | Teléfono | Dirección    *
 * ═══════════════════════════════════════════════════════════════ */

/** Se ejecuta dentro del navegador: no puede usar nada de fuera. */
function extraerBizkaia() {
  const limpiar = t => (t || '').replace(/\s+/g, ' ').trim();
  const filas = [];
  let horario = '';

  // Recorre el documento en orden para saber bajo qué horario está cada fila
  const walker = document.createTreeWalker(document.body, 5); // elementos y texto
  let nodo;
  while ((nodo = walker.nextNode())) {
    if (nodo.nodeType === 3) {
      const m = nodo.textContent.match(/Horario\s*:\s*(\d{2}:\d{2}\s*-\s*\d{2}:\d{2})/i);
      if (m) horario = m[1];
      continue;
    }
    if (nodo.tagName !== 'TR') continue;
    // Solo filas de farmacia: las que enlazan a su ficha de detalle
    if (!nodo.querySelector('a[href*="index.php?p="]')) continue;

    const c = Array.from(nodo.querySelectorAll('td'));
    if (c.length < 5) continue;

    // La celda del nombre puede llevar un aviso tras un <br>: nos quedamos con el nombre
    const nombre = limpiar(c[2].textContent.split(/Esta farmacia/i)[0]);

    filas.push({
      nombre,
      direccion: limpiar(c[4].textContent),
      municipio: limpiar(c[0].textContent),
      telefono:  c[3].textContent.replace(/\D/g, '').slice(0, 9),
      provincia: 'BIZKAIA',
      horario
    });
  }
  return filas;
}

async function scrapeBizkaia(page) {
  console.log('\n🔴 BIZKAIA: navegando a cofbizkaia.eus...');

  await reintentar(async () => {
    await page.goto('https://www.cofbizkaia.eus/farmacia_de_guardia/', {
      waitUntil: 'domcontentloaded',
      timeout: TIMEOUT
    });
    await page.waitForSelector('a[href*="index.php?p="]', { timeout: TIMEOUT });
  });

  const filas = await page.evaluate(extraerBizkaia);

  // Una farmacia con varios turnos sale una sola vez, con todos sus horarios
  const porClave = new Map();
  for (const f of filas) {
    const clave = `${f.nombre.toLowerCase()}|${f.municipio.toLowerCase()}`;
    const previa = porClave.get(clave);
    if (!previa) porClave.set(clave, f);
    else if (!previa.horario.includes(f.horario)) previa.horario += `, ${f.horario}`;
  }

  const unicos = [...porClave.values()];
  if (unicos.length === 0) throw new Error('tabla vacía (¿cambió la web del COF?)');

  console.log(`✅ BIZKAIA: ${unicos.length} farmacias (${filas.length} turnos)`);
  return unicos;
}


/* ═══════════════════════════════════════════════════════════════ *
 *  ÚLTIMOS DATOS BUENOS                                             *
 *  Van aparte, en "anteriores": nunca se mezclan con los de hoy.    *
 * ═══════════════════════════════════════════════════════════════ */

async function leerGist() {
  // Si no se puede leer el Gist, el script falla y NO se sobrescribe
  const url = `https://gist.githubusercontent.com/jsersan/${process.env.GIST_ID}` +
              `/raw/guardias-output.json?t=${Date.now()}`;
  const r = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) });
  if (!r.ok) throw new Error(`No se pudo leer el Gist: HTTP ${r.status}`);
  return r.json();
}

/** Turnos de noche de ayer: siguen activos de madrugada. */
function nocheDeAyer(previo) {
  const hoy  = new Date();
  const ayer = new Date(hoy);
  ayer.setDate(ayer.getDate() - 1);
  const dia = new Date(previo.fecha).toDateString();

  if (dia === hoy.toDateString()) return previo.nocheAyer || [];  // ya guardados hoy
  if (dia !== ayer.toDateString()) return [];

  // Un turno cruza la medianoche si termina antes (o a la misma hora) que empieza
  const nocturno = f =>
    [...(f.horario || '').matchAll(/(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})/g)]
      .some(m => +m[3] * 60 + +m[4] <= +m[1] * 60 + +m[2]);

  return ['gipuzkoa', 'alava', 'bizkaia'].flatMap(p => (previo[p] || []).filter(nocturno));
}

function datosAnteriores(previo, vacias) {
  const anteriores = {};
  for (const p of vacias) {
    if (previo[p]?.length) anteriores[p] = { fecha: previo.fecha, farmacias: previo[p] };
    else if (previo.anteriores?.[p]) anteriores[p] = previo.anteriores[p];  // conserva su fecha
  }
  return anteriores;
}


/* ═══════════════════════════════════════════════════════════════ *
 *  MAIN                                                             *
 * ═══════════════════════════════════════════════════════════════ */

(async () => {
  console.log('╔══════════════════════════════════════════════════╗');
  console.log('║  SCRAPER GUARDIAS v6 — GitHub Actions             ║');
  console.log('╚══════════════════════════════════════════════════╝');
  console.log(`Fecha: ${fechaISO()}  ·  ${new Date().toISOString()}\n`);

  const browser = await puppeteer.launch({
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu'
    ]
  });

  const errores = [];

  async function run(nombre, fn) {
    const page = await browser.newPage();
    page.setDefaultTimeout(TIMEOUT);
    try {
      return await fn(page);
    } catch (e) {
      errores.push(`${nombre}: ${e.message}`);
      console.error(`❌ ${nombre} ERROR:`, e.message);
      return [];
    } finally {
      await page.close().catch(() => {});
    }
  }

  // Secuencial para no consumir demasiada RAM en Actions
  const gipuzkoa = await run('Gipuzkoa', scrapeGipuzkoa);
  const alava    = await run('Álava',    scrapeAlava);
  const bizkaia  = await run('Bizkaia',  scrapeBizkaia);

  await browser.close();

  const provincias = { gipuzkoa, alava, bizkaia };
  const previo     = await leerGist();
  const anteriores = datosAnteriores(
    previo, Object.keys(provincias).filter(p => !provincias[p].length)
  );

  const output = {
    tipo:     'farmacias-guardia',
    fecha:    new Date().toISOString(),
    total:    gipuzkoa.length + alava.length + bizkaia.length,
    gipuzkoa,
    alava,
    bizkaia,
    anteriores,
    nocheAyer: nocheDeAyer(previo),
    errores
  };

  console.log('\n📊 RESUMEN:');
  console.log(`   🔵 Gipuzkoa: ${gipuzkoa.length}`);
  console.log(`   🟢 Álava:    ${alava.length}`);
  console.log(`   🔴 Bizkaia:  ${bizkaia.length}`);
  console.log(`   📦 Total:    ${output.total}`);
  if (errores.length) console.log(`   ⚠️  Errores:  ${errores.join(' | ')}`);

  fs.writeFileSync('guardias-output.json', JSON.stringify(output, null, 2));
  console.log('\n✅ guardias-output.json generado');

  // Se publica siempre; el último paso del workflow avisa si falta alguna
  process.exit(0);
})();
