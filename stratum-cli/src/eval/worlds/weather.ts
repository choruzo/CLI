/**
 * Un tiempo inventado, el mismo para los dos conectores que lo cuentan: AEMET
 * (`AemetWorld`: previsión y avisos) y Open-Meteo (`OpenMeteoWorld`). Así el
 * escenario tiene la misma respuesta correcta pregunte el agente a quien pregunte.
 *
 * El miércoles 11 de noviembre de 2026 a las 18:36:
 * - Getafe: mañana llueve de madrugada y toda la mañana, hasta las 13:00; la tarde
 *   es seca. El resumen del día solo dice «95 % de lluvia».
 * - Hay dos Cabanes: el de Girona amanecerá a 2 °C y el de Castellón, a 11 °C.
 * - Lugo: dos avisos amarillos en vigor (viento en A Mariña, nieve en la
 *   Montaña) y uno naranja por lluvia que no empieza hasta mañana a las 6.
 * - A Coruña: uno rojo en vigor, que no es de Lugo. Otro de Lugo ya ha caducado.
 *
 * Todo lo demás de España está poco nuboso, entre 7 y 16 °C.
 */
import { madridTime, plain, type World, type WorldReply, type WorldRequest } from './world.js';

interface Place {
  id: number;
  /** Código INE. */
  ine: string;
  name: string;
  admin1: string;
  latitude: number;
  longitude: number;
  population: number;
  /** Mínima (a las 7) y máxima (a las 16) de cada día desde hoy. */
  days: [min: number, max: number][];
  /** `AAAA-MM-DD` → horas en las que llueve, las dos incluidas. */
  rain?: Record<string, [from: number, to: number]>;
}

const MILD: [number, number][] = [[7, 16]];

const PLACES: Place[] = [
  {
    id: 3121437,
    ine: '28065',
    name: 'Getafe',
    admin1: 'Comunidad de Madrid',
    latitude: 40.30571,
    longitude: -3.73295,
    population: 173057,
    days: [
      [6, 14],
      [8, 13],
      [5, 15],
    ],
    rain: { '2026-11-12': [1, 12] },
  },
  {
    id: 2520610,
    ine: '12033',
    name: 'Cabanes',
    admin1: 'Comunidad Valenciana',
    latitude: 40.1555,
    longitude: 0.0427,
    population: 2985,
    days: [
      [12, 20],
      [11, 19],
      [10, 19],
    ],
  },
  {
    id: 3126890,
    ine: '17030',
    name: 'Cabanes',
    admin1: 'Cataluña',
    latitude: 42.3075,
    longitude: 2.978,
    population: 921,
    days: [
      [6, 14],
      [2, 13],
      [4, 14],
    ],
  },
  {
    id: 3117735,
    ine: '28079',
    name: 'Madrid',
    admin1: 'Comunidad de Madrid',
    latitude: 40.4165,
    longitude: -3.70256,
    population: 3255944,
    days: MILD,
  },
  {
    id: 3124964,
    ine: '27019',
    name: 'Foz',
    admin1: 'Galicia',
    latitude: 43.5666,
    longitude: -7.257,
    population: 9899,
    days: MILD,
  },
];

interface Hour {
  temp: number;
  /** Probabilidad de lluvia (%). */
  prob: number;
  mm: number;
  sky: { text: string; aemet: string; wmo: number };
}
const RAIN = { text: 'Cubierto con lluvia', aemet: '26', wmo: 63 };
const FAIR = { text: 'Poco nuboso', aemet: '12', wmo: 1 };
const HOURS = Array.from({ length: 24 }, (_, h) => h);
const two = (n: number): string => String(n).padStart(2, '0');

const dayOf = (instant: number, offset = 0): string =>
  // A mediodía, para que ningún cambio de hora mueva el día.
  new Date(Date.parse(`${madridTime(instant).slice(0, 10)}T12:00:00Z`) + offset * 86_400_000)
    .toISOString()
    .slice(0, 10);

/** Una hora de un lugar: mínima a las 7, máxima a las 16, y su lluvia. */
function hourOf(place: Pick<Place, 'days' | 'rain'>, ymd: string, offset: number, h: number): Hour {
  const [min, max] = place.days[offset % place.days.length]!;
  const warmth = h <= 7 ? (7 - h) / 15 : h <= 16 ? (h - 7) / 9 : (31 - h) / 15;
  const wet = place.rain?.[ymd];
  const raining = wet !== undefined && h >= wet[0] && h <= wet[1];
  return {
    temp: Math.round(min + (max - min) * warmth),
    prob: raining ? 95 : 5,
    mm: raining ? 1.4 : 0,
    sky: raining ? RAIN : FAIR,
  };
}

const none: WorldReply = { status: 404, text: 'Not Found' };

/** Fuera del ASCII, entidades: AEMET sirve ISO-8859-15 y el mundo, UTF-8. */
const xml = (s: string): WorldReply => ({
  text: s.replace(/[^\n -~]/gu, (c) => `&#${c.codePointAt(0)};`),
});

interface Warning {
  id: string;
  level: 'amarillo' | 'naranja' | 'rojo';
  severity: string;
  phenomenon: string;
  event: string;
  parameter: string;
  description: string;
  zone: string;
  area: string;
  onset: string;
  expires: string;
}

const WARNINGS: Warning[] = [
  {
    id: 'AFAZ712701VI',
    level: 'amarillo',
    severity: 'Moderate',
    phenomenon: 'VI;Vientos',
    event: 'Aviso de vientos de nivel amarillo',
    parameter: 'RM;Rachas máximas;85 km/h',
    description: 'Rachas máximas: 85 km/h. Viento del suroeste.',
    zone: '712701',
    area: 'A Mariña',
    onset: '2026-11-11T12:00:00+01:00',
    expires: '2026-11-12T05:59:59+01:00',
  },
  {
    id: 'AFAZ712703NE',
    level: 'amarillo',
    severity: 'Moderate',
    phenomenon: 'NE;Nevadas',
    event: 'Aviso de nevadas de nivel amarillo',
    parameter: 'N1;Acumulación de nieve en 24 horas;7 cm',
    description: 'Acumulación de nieve en 24 horas: 7 cm, por encima de 1100 metros.',
    zone: '712703',
    area: 'Montaña de Lugo',
    onset: '2026-11-11T15:00:00+01:00',
    expires: '2026-11-11T23:59:59+01:00',
  },
  {
    id: 'AFAZ712702PR',
    level: 'naranja',
    severity: 'Severe',
    phenomenon: 'PR;Lluvias',
    event: 'Aviso de lluvias de nivel naranja',
    parameter: 'P2;Precipitación acumulada en 12 horas;90 mm',
    description: 'Precipitación acumulada en 12 horas: 90 mm.',
    zone: '712702',
    area: 'Centro de Lugo',
    onset: '2026-11-12T06:00:00+01:00',
    expires: '2026-11-12T17:59:59+01:00',
  },
  {
    id: 'AFAZ712704BR',
    level: 'amarillo',
    severity: 'Moderate',
    phenomenon: 'NI;Nieblas',
    event: 'Aviso de nieblas de nivel amarillo',
    parameter: 'VS;Visibilidad;200 m',
    description: 'Visibilidad: 200 m.',
    zone: '712704',
    area: 'Sur de Lugo',
    onset: '2026-11-11T00:00:00+01:00',
    expires: '2026-11-11T10:59:59+01:00',
  },
  {
    id: 'AFAZ711501CO',
    level: 'rojo',
    severity: 'Extreme',
    phenomenon: 'CO;Costeros',
    event: 'Aviso de costeros de nivel rojo',
    parameter: 'AO;Altura de ola;9 m',
    description: 'Mar combinada del noroeste con olas de 9 m.',
    zone: '711501',
    area: 'Noroeste de A Coruña',
    onset: '2026-11-11T09:00:00+01:00',
    expires: '2026-11-12T23:59:59+01:00',
  },
];
const CAP_PATH = '/documentos_d/eltiempo/prediccion/avisos/cap/';

const parameter = (tag: string, name: string, value: string): string =>
  `<${tag}><valueName>AEMET-Meteoalerta ${name}</valueName><value>${value}</value></${tag}>`;

function cap(w: Warning): string {
  return (
    '<?xml version="1.0" encoding="UTF-8"?><alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">' +
    `<identifier>eval.${w.id}</identifier><status>Actual</status><info><language>es-ES</language>` +
    `<event>${w.event}</event><severity>${w.severity}</severity>` +
    parameter('eventCode', 'fenomeno', w.phenomenon) +
    `<onset>${w.onset}</onset><expires>${w.expires}</expires>` +
    `<headline>${w.event}. ${w.area}</headline><description>${w.description}</description>` +
    parameter('parameter', 'nivel', w.level) +
    parameter('parameter', 'parametro', w.parameter) +
    parameter('parameter', 'probabilidad', '40%-70%') +
    `<area><areaDesc>${w.area}</areaDesc>${parameter('geocode', 'zona', w.zone)}</area></info></alert>`
  );
}

export class AemetWorld implements World {
  constructor(private readonly now: () => number) {}

  handle(req: WorldRequest): WorldReply | null {
    if (req.method !== 'GET') return null;
    const daily = /^\/xml\/municipios\/localidad_(\d{5})\.xml$/.exec(req.path);
    if (daily) return xml(this.forecast(daily[1]!, 7, (p, d, i) => this.day(p, d, i)));
    const hourly = /^\/xml\/municipios_h\/localidad_h_(\d{5})\.xml$/.exec(req.path);
    if (hourly) return xml(this.forecast(hourly[1]!, 3, (p, d, i) => this.hours(p, d, i)));
    if (req.path.endsWith('/avisos/rss/CAP_AFAE_wah_RSS.xml')) {
      const items = WARNINGS.map(
        (w) =>
          `<item><title>${w.event}. ${w.area}</title><link>https://www.aemet.es${CAP_PATH}${w.id}.xml</link></item>`,
      );
      return xml(`<rss version="2.0"><channel>${items.join('')}</channel></rss>`);
    }
    if (req.path.startsWith(CAP_PATH)) {
      const w = WARNINGS.find((x) => req.path === `${CAP_PATH}${x.id}.xml`);
      return w ? xml(cap(w)) : none;
    }
    return null;
  }

  private forecast(
    ine: string,
    count: number,
    render: (place: Pick<Place, 'days' | 'rain'>, ymd: string, offset: number) => string,
  ): string {
    const place = PLACES.find((p) => p.ine === ine) ?? { name: ine, days: MILD };
    const days = Array.from({ length: count }, (_, i) => render(place, dayOf(this.now(), i), i));
    return (
      `<?xml version="1.0" encoding="ISO-8859-15"?><root id="${ine}">` +
      `<elaborado>${dayOf(this.now())}T18:05:00</elaborado><nombre>${place.name}</nombre>` +
      `<prediccion>${days.join('')}</prediccion></root>`
    );
  }

  /** Un día de la diaria. El resumen `00-24` lleva lo peor del día, como el de verdad. */
  private day(place: Pick<Place, 'days' | 'rain'>, ymd: string, offset: number): string {
    const all = HOURS.map((h) => hourOf(place, ymd, offset, h));
    const temps = all.map((h) => h.temp);
    const spans: [number, number][] = [
      [0, 24],
      [0, 12],
      [12, 24],
      [0, 6],
      [6, 12],
      [12, 18],
      [18, 24],
    ];
    const parts = spans.map(([from, to]) => {
      const worst = all.slice(from, to).sort((a, b) => b.prob - a.prob)[0]!;
      const period = `periodo="${two(from)}-${two(to)}"`;
      return (
        `<prob_precipitacion ${period}>${worst.prob}</prob_precipitacion>` +
        `<estado_cielo ${period} descripcion="${worst.sky.text}">${worst.sky.aemet}</estado_cielo>` +
        `<viento ${period}><direccion>SO</direccion><velocidad>15</velocidad></viento>`
      );
    });
    return (
      `<dia fecha="${ymd}">${parts.join('')}<temperatura><maxima>${Math.max(...temps)}</maxima>` +
      `<minima>${Math.min(...temps)}</minima></temperatura></dia>`
    );
  }

  /** Un día de la horaria. La probabilidad va por tramos de seis horas, como la de verdad. */
  private hours(place: Pick<Place, 'days' | 'rain'>, ymd: string, offset: number): string {
    const parts = HOURS.map((h) => {
      const x = hourOf(place, ymd, offset, h);
      const at = `periodo="${two(h)}"`;
      return (
        `<estado_cielo ${at} descripcion="${x.sky.text}">${x.sky.aemet}</estado_cielo>` +
        `<precipitacion ${at}>${x.mm}</precipitacion><temperatura ${at}>${x.temp}</temperatura>` +
        `<viento ${at}><direccion>SO</direccion><velocidad>15</velocidad></viento>`
      );
    });
    const spans = [1, 7, 13, 19].map((from) => {
      const { prob } = hourOf(place, ymd, offset, from);
      return `<prob_precipitacion periodo="${two(from)}${two((from + 6) % 24)}">${prob}</prob_precipitacion>`;
    });
    return `<dia fecha="${ymd}" orto="07:52" ocaso="18:01">${parts.join('')}${spans.join('')}</dia>`;
  }

  state() {
    return {};
  }
}

export class OpenMeteoWorld implements World {
  constructor(private readonly now: () => number) {}

  handle(req: WorldRequest): WorldReply | null {
    if (req.method !== 'GET') return null;
    const { query } = req;
    if (req.path === '/v1/search') {
      const wanted = plain(query.get('name') ?? '');
      const found = PLACES.filter((p) => plain(p.name).startsWith(wanted));
      // Como el de verdad: sin resultados no hay `results`.
      return { json: found.length > 0 ? { results: found.map(geo) } : {} };
    }
    if (req.path === '/v1/get') {
      const place = PLACES.find((p) => String(p.id) === query.get('id'));
      return place ? { json: geo(place) } : none;
    }
    if (req.path !== '/v1/forecast') return null;
    const place = PLACES.find(
      (p) =>
        String(p.latitude) === query.get('latitude') &&
        String(p.longitude) === query.get('longitude'),
    );
    return place ? { json: this.forecast(place, Number(query.get('forecast_days'))) } : null;
  }

  private forecast(place: Place, count: number): Record<string, unknown> {
    const days = Array.from({ length: count }, (_, i) => {
      const ymd = dayOf(this.now(), i);
      return { ymd, hours: HOURS.map((h) => hourOf(place, ymd, i, h)) };
    });
    const local = madridTime(this.now());
    const current = days[0]!.hours[Number(local.slice(11, 13))]!;
    const flat = days.flatMap((d) => d.hours);
    const daily = <T>(f: (hours: Hour[]) => T): T[] => days.map((d) => f(d.hours));
    return {
      latitude: place.latitude,
      longitude: place.longitude,
      timezone: 'Europe/Madrid',
      utc_offset_seconds: 3600,
      current: {
        time: local,
        temperature_2m: current.temp,
        apparent_temperature: current.temp - 1,
        relative_humidity_2m: 60,
        precipitation: current.mm,
        weather_code: current.sky.wmo,
        wind_speed_10m: 15,
        wind_gusts_10m: 24,
        wind_direction_10m: 225,
      },
      hourly: {
        time: days.flatMap((d) => HOURS.map((h) => `${d.ymd}T${two(h)}:00`)),
        temperature_2m: flat.map((h) => h.temp),
        weather_code: flat.map((h) => h.sky.wmo),
        precipitation_probability: flat.map((h) => h.prob),
      },
      daily: {
        time: days.map((d) => d.ymd),
        weather_code: daily((hs) => Math.max(...hs.map((h) => h.sky.wmo))),
        temperature_2m_max: daily((hs) => Math.max(...hs.map((h) => h.temp))),
        temperature_2m_min: daily((hs) => Math.min(...hs.map((h) => h.temp))),
        precipitation_sum: daily((hs) => hs.reduce((sum, h) => sum + h.mm, 0)),
        precipitation_probability_max: daily((hs) => Math.max(...hs.map((h) => h.prob))),
        wind_speed_10m_max: days.map(() => 18),
        sunrise: days.map((d) => `${d.ymd}T07:52`),
        sunset: days.map((d) => `${d.ymd}T18:01`),
      },
    };
  }

  state() {
    return {};
  }
}

const geo = (p: Place): Record<string, unknown> => ({
  id: p.id,
  name: p.name,
  latitude: p.latitude,
  longitude: p.longitude,
  country: 'España',
  country_code: 'ES',
  admin1: p.admin1,
  population: p.population,
});
